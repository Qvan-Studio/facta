import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { VIEWER_CSP } from "../../src/viewer/security-headers.ts";
import { viewerRoutes } from "../../src/viewer/routes.ts";
import { bearer, httpCall, type HttpResult } from "../helpers/http-client.ts";
import { startViewer, type ViewerHarness } from "./support.ts";

/* Who may reach the viewer: the launch code, the cookie, the headers and the cross-site guards. */

const EXPECTED_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; font-src 'none'; " +
  "object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; require-trusted-types-for 'script'";

let viewer: ViewerHarness;

beforeEach(async () => {
  viewer = await startViewer();
});

afterEach(async () => {
  await viewer.stop();
});

function cookieParts(res: HttpResult): { name: string; value: string; attributes: string[] } {
  const header = res.headers["set-cookie"];
  expect(header).toHaveLength(1);
  const [pair = "", ...attributes] = (header?.[0] ?? "").split("; ");
  const [name = "", value = ""] = pair.split("=");
  return { name, value, attributes: attributes.sort() };
}

describe("viewer.launchCode", () => {
  it("answers with a loopback URL that carries the code in the fragment", async () => {
    const { url, expiresAt, code } = await viewer.launch();
    expect(url).toBe(`${viewer.origin}/viewer#code=${code}`);
    expect(code).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(Date.parse(expiresAt)).toBe(viewer.clock.wallMs() + 60_000);
  });

  it("is not reachable over HTTP, even with the token", async () => {
    const res = await httpCall({ port: viewer.port, method: "POST", path: "/viewer.launchCode", headers: bearer(viewer.token), body: {} });
    expect(res.status).toBe(404);
  });
});

describe("POST /viewer/session", () => {
  it("trades a code for a CSRF token and a strict session cookie", async () => {
    const res = await viewer.exchange((await viewer.launch()).code);
    expect(res.status).toBe(200);
    expect((res.json as { csrfToken: string }).csrfToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const cookie = cookieParts(res);
    expect(cookie.name).toBe(`facta_viewer_${viewer.port}`);
    expect(cookie.value).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(cookie.attributes).toEqual(["HttpOnly", "Max-Age=28800", "Path=/", "SameSite=Strict"]);
    expect(res.text).not.toContain(cookie.value);
    expect(res.text).not.toContain(viewer.token);
  });

  it("refuses a used code and an unknown one", async () => {
    const { code } = await viewer.launch();
    expect((await viewer.exchange(code)).status).toBe(200);
    const again = await viewer.exchange(code);
    expect(again.status).toBe(401);
    expect(again.headers["set-cookie"]).toBeUndefined();
    expect((await viewer.exchange("A".repeat(43))).status).toBe(401);
  });

  it("refuses a code that is 60 seconds old", async () => {
    const { code } = await viewer.launch();
    viewer.clock.advance(60_000);
    expect((await viewer.exchange(code)).status).toBe(401);
  });

  it.each([
    ["a wrong Content-Type", { "content-type": "text/plain" }, 415],
    ["a foreign Origin", { origin: "http://evil.example" }, 403],
    ["no Origin", { origin: "" }, 403],
    ["a cross-site fetch", { "sec-fetch-site": "cross-site" }, 403],
    ["a same-site fetch", { "sec-fetch-site": "same-site" }, 403],
  ])("refuses %s without spending the code", async (_name, headers, status) => {
    const { code } = await viewer.launch();
    const res = await viewer.exchange(code, headers as Record<string, string>);
    expect(res.status).toBe(status);
    expect(res.headers["set-cookie"]).toBeUndefined();
    expect((await viewer.exchange(code)).status).toBe(200);
  });
});

describe("the session", () => {
  it("is required: no cookie, a made-up cookie or only the token gets 401", async () => {
    const forged = { cookie: `facta_viewer_${viewer.port}=${"A".repeat(43)}`, csrf: "x" };
    expect((await viewer.get("/viewer/api/scopes", null)).status).toBe(401);
    expect((await viewer.get("/viewer/api/scopes", forged)).status).toBe(401);
    expect((await viewer.get("/viewer/api/scopes", null, bearer(viewer.token))).status).toBe(401);
  });

  it("gives the CSRF token again after a reload", async () => {
    const session = await viewer.login();
    const res = await viewer.get("/viewer/api/session", session);
    expect(res.json).toEqual({ csrfToken: session.csrf });
  });

  it("is found behind a stale cookie of the same name", async () => {
    const session = await viewer.login();
    const stale = `facta_viewer_${viewer.port}=${"A".repeat(43)}`;
    const res = await viewer.get("/viewer/api/session", null, { cookie: `${stale}; ${session.cookie}` });
    expect(res.status).toBe(200);
  });

  it("ends after 30 idle minutes", async () => {
    const session = await viewer.login();
    viewer.clock.advance(30 * 60_000);
    expect((await viewer.get("/viewer/api/scopes", session)).status).toBe(401);
  });

  it("ends on logout, which needs the CSRF token and expires the cookie", async () => {
    const session = await viewer.login();
    expect((await viewer.post("/viewer/api/logout", session, {}, { "x-facta-csrf": "" })).status).toBe(403);
    expect((await viewer.get("/viewer/api/scopes", session)).status).toBe(200);
    const res = await viewer.post("/viewer/api/logout", session);
    expect(res.status).toBe(200);
    expect(cookieParts(res)).toMatchObject({ value: "", attributes: ["HttpOnly", "Max-Age=0", "Path=/", "SameSite=Strict"] });
    expect((await viewer.get("/viewer/api/scopes", session)).status).toBe(401);
  });
});

function expectViewerHeaders(res: HttpResult): void {
  expect(res.headers).toMatchObject({
    "content-security-policy": EXPECTED_CSP,
    "x-frame-options": "DENY",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
    "cross-origin-opener-policy": "same-origin",
    "cross-origin-resource-policy": "same-origin",
  });
  expect(Object.keys(res.headers).filter((name) => name.startsWith("access-control-"))).toEqual([]);
}

describe("headers", () => {
  it("has the exact policy", () => {
    expect(VIEWER_CSP).toBe(EXPECTED_CSP);
  });

  it("are on the page, the assets, API answers and refusals", async () => {
    const session = await viewer.login();
    const answers = [
      await viewer.get("/viewer", null),
      await viewer.get("/viewer/assets/app.css", null),
      await viewer.get("/viewer/assets/views/memory.js", null),
      await viewer.get("/viewer/api/scopes", session),
      await viewer.get("/viewer/api/scopes", null),
      await viewer.get("/viewer/nothing", null),
      await viewer.get("/%76iewer", null),
      await viewer.get("/viewer", null, { host: "evil.example" }),
      await viewer.exchange("A".repeat(43)),
    ];
    expect(answers.map((res) => res.status)).toEqual([200, 200, 200, 200, 401, 404, 200, 403, 401]);
    for (const res of answers) expectViewerHeaders(res);
    for (const res of answers.slice(3, 5)) expect(res.headers["cache-control"]).toBe("no-store");
  });

  it("are not put on the other routes", async () => {
    const res = await viewer.get("/health", null, bearer(viewer.token));
    expect(res.headers["content-security-policy"]).toBe("default-src 'none'; frame-ancestors 'none'");
    expect(res.headers["cross-origin-opener-policy"]).toBeUndefined();
  });

  it("answers OPTIONS with 405 and no CORS headers", async () => {
    for (const path of ["/viewer", "/viewer/session", "/viewer/api/scopes"]) {
      const res = await httpCall({
        port: viewer.port,
        method: "OPTIONS",
        path,
        headers: { origin: viewer.origin, "access-control-request-method": "POST" },
      });
      expect(res.status).toBe(405);
      expectViewerHeaders(res);
    }
  });
});

describe("cross-site requests", () => {
  it.each(["cross-site", "same-site"])("get 403 on every API path when %s, with or without a session", async (site) => {
    const session = await viewer.login();
    const paths = ["/viewer/api/session", "/viewer/api/scopes", "/viewer/api/memories"];
    for (const path of paths) {
      expect((await viewer.get(path, session, { "sec-fetch-site": site })).status).toBe(403);
      expect((await viewer.get(path, null, { "sec-fetch-site": site })).status).toBe(403);
    }
  });

  it("allows same-origin fetches, and a typed address for the page only", async () => {
    const session = await viewer.login();
    expect((await viewer.get("/viewer/api/scopes", session, { "sec-fetch-site": "same-origin" })).status).toBe(200);
    expect((await viewer.get("/viewer/api/scopes", session, { "sec-fetch-site": "none" })).status).toBe(403);
    expect((await viewer.get("/viewer", null, { "sec-fetch-site": "none" })).status).toBe(200);
    expect((await viewer.get("/viewer", null, { "sec-fetch-site": "cross-site" })).status).toBe(403);
  });

  it("get 403 with a foreign Origin", async () => {
    const session = await viewer.login();
    expect((await viewer.get("/viewer/api/scopes", session, { origin: "http://evil.example" })).status).toBe(403);
  });
});

describe("the page and its assets", () => {
  it("has no inline code", async () => {
    const res = await viewer.get("/viewer", null);
    expect(res.headers["content-type"]).toBe("text/html; charset=utf-8");
    const scripts = [...res.text.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)];
    expect(scripts).toHaveLength(1);
    for (const [, attributes, inner] of scripts) {
      expect(attributes).toContain('src="/viewer/assets/main.js"');
      expect(inner).toBe("");
    }
    expect(res.text).not.toMatch(/<style\b|\sstyle\s*=|<[^>]*\son[a-z]+\s*=|javascript:/i);
  });

  it.each(["index.html", "nothing.js", "..%2Findex.html", "..%2F..%2Fpackage.json", "__proto__"])(
    "does not serve %s as an asset",
    async (name) => {
      expect((await viewer.get(`/viewer/assets/${name}`, null)).status).toBe(404);
    },
  );

  it("has no public route but the page, its assets and the code exchange", () => {
    const routes = viewerRoutes({} as Parameters<typeof viewerRoutes>[0]);
    const open = routes.filter((route) => route.auth === "public").map((route) => `${route.method} ${route.path}`);
    expect(open.sort()).toEqual([
      "GET /viewer",
      "GET /viewer/assets/:file",
      "GET /viewer/assets/views/:file",
      "POST /viewer/session",
    ]);
    expect(routes.every((route) => route.auth === "public" || route.auth === "session")).toBe(true);
    expect(routes.every((route) => route.guard !== undefined || route.path.startsWith("/viewer/assets/"))).toBe(true);
  });
});
