import { afterEach, describe, expect, it, vi } from "vitest";
import { createApi } from "../../../src/viewer/web/api.ts";

/* The page's calls, against a stand-in for the daemon: the session cookie is shared by all tabs. */

const answer = (status: number, body: unknown): Response => new Response(JSON.stringify(body), { status });
const refusal = (status: number, code: string): Response => answer(status, { error: { code, message: `refused: ${code}` } });

/** `current` is the CSRF token of the session in the cookie; null when no session is left. */
function daemon(current: string | null, postCode = "bad_csrf") {
  const calls: string[] = [];
  vi.stubGlobal("fetch", async (path: string, init: RequestInit) => {
    const sent = (init.headers as Record<string, string> | undefined)?.["x-facta-csrf"];
    calls.push(sent === undefined ? path : `${path} ${sent}`);
    if (current === null && path === "/viewer/api/session") return refusal(401, "unauthorized");
    if (path === "/viewer/api/session") return answer(200, { csrfToken: current });
    return sent === current ? answer(200, { done: true }) : refusal(403, postCode);
  });
  return calls;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("a POST after another tab replaced the session cookie", () => {
  it("takes the new token and sends the request once more, then keeps the token", async () => {
    const calls = daemon("new");
    const api = createApi("old", () => undefined);
    await expect(api.post("/viewer/api/search")).resolves.toEqual({ done: true });
    await api.post("/viewer/api/search");
    expect(calls).toEqual([
      "/viewer/api/search old",
      "/viewer/api/session",
      "/viewer/api/search new",
      "/viewer/api/search new",
    ]);
  });

  it("retries only once", async () => {
    const calls: string[] = [];
    vi.stubGlobal("fetch", async (path: string) => {
      calls.push(path);
      return path === "/viewer/api/session" ? answer(200, { csrfToken: "new" }) : refusal(403, "bad_csrf");
    });
    await expect(createApi("old", () => undefined).post("/viewer/api/search")).rejects.toMatchObject({ status: 403, code: "bad_csrf" });
    expect(calls).toEqual(["/viewer/api/search", "/viewer/api/session", "/viewer/api/search"]);
  });

  it("leaves any other refusal alone", async () => {
    const calls = daemon("new", "bad_origin");
    await expect(createApi("old", () => undefined).post("/viewer/api/search")).rejects.toMatchObject({ code: "bad_origin" });
    expect(calls).toEqual(["/viewer/api/search old"]);
  });

  it("says the session has ended when there is none to take a token from", async () => {
    daemon(null);
    const ended = vi.fn();
    await expect(createApi("old", ended).post("/viewer/api/search")).rejects.toMatchObject({ status: 401 });
    expect(ended).toHaveBeenCalledOnce();
  });
});
