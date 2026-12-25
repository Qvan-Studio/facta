import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { HistoryVersionSchema } from "../../src/ipc/methods.ts";
import type { BlameEntry, MemoryDetail, MemoryListItem, VersionEntry } from "../../src/viewer/api-types.ts";
import { versionEntry } from "../../src/viewer/views.ts";
import { startViewer, type Session, type ViewerHarness } from "./support.ts";

/* What a logged-in page can read and change. */

const INJECTION = `<img src=x onerror="alert(1)">`;

let viewer: ViewerHarness;
let session: Session;

beforeEach(async () => {
  viewer = await startViewer();
  session = await viewer.login();
});

afterEach(async () => {
  await viewer.stop();
});

interface List {
  items: MemoryListItem[];
  nextCursor: string | null;
}

const list = async (query = ""): Promise<List> => (await viewer.get(`/viewer/api/memories${query}`, session)).json as List;

describe("reading", () => {
  it("counts live memories by scope", async () => {
    await viewer.remember("Use tabs in this project");
    await viewer.remember("Widgets ship on Friday", "repo:acme/widgets");
    await viewer.remember("Widgets are blue", "repo:acme/widgets");
    const res = await viewer.get("/viewer/api/scopes", session);
    expect(res.json).toEqual({
      scopes: [
        { scope: "global", count: 1 },
        { scope: "repo:acme/widgets", count: 2 },
      ],
    });
  });

  it("pages a scope newest first, 50 at a time", async () => {
    for (let n = 0; n < 120; n += 1) {
      await viewer.remember(`made-up memory ${n}`);
      viewer.clock.advance(10);
    }
    await viewer.remember("elsewhere", "repo:acme/widgets");
    const first = await list("?scope=global");
    const second = await list(`?scope=global&cursor=${first.nextCursor}`);
    const third = await list(`?scope=global&cursor=${second.nextCursor}`);
    expect([first.items.length, second.items.length, third.items.length]).toEqual([50, 50, 20]);
    expect(third.nextCursor).toBeNull();
    const texts = [first, second, third].flatMap((page) => page.items.map((item) => item.preview));
    expect(texts).toEqual(Array.from({ length: 120 }, (_, n) => `made-up memory ${119 - n}`));
  });

  it("describes a memory, with a preview cut at 280 characters", async () => {
    const text = `${INJECTION}${"x".repeat(400)}`;
    const at = new Date(viewer.clock.wallMs()).toISOString();
    const id = await viewer.remember(text, "repo:acme/widgets");
    const item = { id, scope: "repo:acme/widgets", kind: "fact", pinned: false, source: "agent", createdAt: at, updatedAt: at };
    expect((await list("?limit=1")).items).toEqual([{ ...item, preview: text.slice(0, 280) }]);
    const res = await viewer.get(`/viewer/api/memories/${id}`, session);
    expect(res.headers["content-type"]).toBe("application/json; charset=utf-8");
    expect(res.json as MemoryDetail).toEqual({ ...item, preview: text.slice(0, 280), text, tags: [], versionCount: 1 });
  });

  it("says a revised memory was created when it was first learned", async () => {
    const learned = new Date(viewer.clock.wallMs()).toISOString();
    const first = await viewer.remember("Deploy on Tuesdays");
    viewer.clock.advance(60_000);
    const revised = new Date(viewer.clock.wallMs()).toISOString();
    const { id } = await viewer.services.update({ agent: "codex" }, { id: first, text: "Deploy on Thursdays", source: "agent" });
    const res = await viewer.get(`/viewer/api/memories/${id}`, session);
    expect(res.json).toMatchObject({ createdAt: learned, updatedAt: revised, versionCount: 2 });
  });

  it("searches by a POSTed query, in one scope or all of them, without recording use", async () => {
    const id = await viewer.remember("The deploy script lives in tools", "repo:acme/widgets");
    await viewer.remember("The deploy window is Tuesday");
    const before = (await viewer.deps.store.ops.since({}, 1000)).ops.length;
    const all = (await viewer.post("/viewer/api/search", session, { query: "deploy" })).json as List;
    expect(all.items).toHaveLength(2);
    const scoped = (await viewer.post("/viewer/api/search", session, { query: "deploy", scope: "repo:acme/widgets" })).json as List;
    expect(scoped.items.map((item) => item.id)).toEqual([id]);
    expect((await viewer.deps.store.ops.since({}, 1000)).ops.length).toBe(before);
    expect((await viewer.deps.store.usage.usage([id])).get(id)).toMatchObject({ useCount: 0, lastUsedAt: null });
  });

  it("shows versions newest first and the ops that made them", async () => {
    const first = await viewer.remember("Deploy on Tuesdays");
    viewer.clock.advance(1000);
    const { id: second } = await viewer.services.update({ agent: "codex" }, { id: first, text: "Deploy on Thursdays", source: "agent" });
    const history = (await viewer.get(`/viewer/api/memories/${second}/history`, session)).json as { versions: VersionEntry[] };
    expect(history.versions.map((v) => [v.versionId, v.opType, v.state, v.text, v.agent])).toEqual([
      [second, "revise/v1", "head", "Deploy on Thursdays", "codex"],
      [first, "remember/v1", "superseded", "Deploy on Tuesdays", "claude-code"],
    ]);
    const blame = (await viewer.get(`/viewer/api/memories/${second}/blame`, session)).json as { ops: BlameEntry[] };
    expect(blame.ops.map((op) => op.opType)).toEqual(["remember/v1", "revise/v1"]);
    expect(blame.ops.every((op) => op.isThisDevice)).toBe(true);
  });

  it.each([
    ["/viewer/api/memories/not-an-id", 400],
    ["/viewer/api/memories/not-an-id/history", 400],
    ["/viewer/api/memories?limit=0", 400],
    ["/viewer/api/memories?limit=101", 400],
    ["/viewer/api/memories?scope=nonsense", 400],
    ["/viewer/api/memories?cursor=%21", 400],
    ["/viewer/api/memories?cursor=abcd", 400],
    ["/viewer/api/memories/0190a000-0000-7000-8000-000000000009", 404],
    ["/viewer/api/memories/0190a000-0000-7000-8000-000000000009/history", 404],
    ["/viewer/api/memories/0190a000-0000-7000-8000-000000000009/blame", 404],
  ])("answers %s with %i and an error object", async (path, status) => {
    const res = await viewer.get(path, session);
    expect(res.status).toBe(status);
    expect(res.json).toMatchObject({ error: { code: expect.any(String), message: expect.any(String) } });
  });
});

describe("VersionEntry", () => {
  it.each([
    [{ status: "live" }, "head"],
    [{ status: "superseded" }, "superseded"],
    [{ status: "superseded", trimmedBy: "t" }, "trimmed"],
    [{ status: "forgotten", trimmedBy: "t" }, "forgotten"],
    [{ status: "expired" }, "expired"],
  ])("maps the socket's history version %j to state %s", (over, state) => {
    const entry = HistoryVersionSchema.parse({
      id: "0190a000-0000-7000-8000-000000000001",
      deviceId: "device",
      hlc: "000000001-0000",
      createdAt: 0,
      trimmedBy: null,
      forgottenBy: null,
      text: null,
      origin: null,
      ...over,
    });
    expect(versionEntry(entry as Parameters<typeof versionEntry>[0], "remember/v1")).toEqual({
      versionId: entry.id,
      opType: "remember/v1",
      at: "1970-01-01T00:00:00.001Z",
      deviceId: "device",
      agent: null,
      sessionId: null,
      text: null,
      state,
    });
  });
});

describe("changing", () => {
  let id: string;
  beforeEach(async () => {
    id = await viewer.remember("A made-up fact");
  });

  const pinned = async () => (await list()).items.map((item) => item.pinned);

  it("pins and unpins", async () => {
    expect((await viewer.post(`/viewer/api/memories/${id}/pin`, session, { pinned: true })).json).toEqual({ pinned: true });
    expect(await pinned()).toEqual([true]);
    await viewer.post(`/viewer/api/memories/${id}/pin`, session, { pinned: false });
    expect(await pinned()).toEqual([false]);
  });

  it("forgets, and leaves history and blame with the content removed", async () => {
    const res = await viewer.post(`/viewer/api/memories/${id}/forget`, session);
    expect(res.json).toEqual({ forgotten: true, versions: 1 });
    expect((await list()).items).toEqual([]);
    expect((await viewer.get(`/viewer/api/memories/${id}`, session)).status).toBe(404);
    const history = (await viewer.get(`/viewer/api/memories/${id}/history`, session)).json as { versions: VersionEntry[] };
    expect(history.versions.map((v) => [v.state, v.text])).toEqual([["forgotten", null]]);
  });

  it.each([
    ["no CSRF token", { "x-facta-csrf": "" }, 403],
    ["a wrong CSRF token", { "x-facta-csrf": "A".repeat(43) }, 403],
    ["no Origin", { origin: "" }, 403],
    ["a foreign Origin", { origin: "http://evil.example" }, 403],
    ["a cross-site fetch", { "sec-fetch-site": "cross-site" }, 403],
    ["no session cookie", { cookie: "" }, 401],
    ["a form's Content-Type", { "content-type": "application/x-www-form-urlencoded" }, 415],
  ])("changes nothing on %s", async (_name, headers, status) => {
    const before = (await viewer.deps.store.ops.since({}, 1000)).ops.length;
    for (const [path, body] of [
      [`/viewer/api/memories/${id}/forget`, {}],
      [`/viewer/api/memories/${id}/pin`, { pinned: true }],
    ] as const) {
      expect((await viewer.post(path, session, body, headers as Record<string, string>)).status).toBe(status);
    }
    expect((await viewer.deps.store.ops.since({}, 1000)).ops.length).toBe(before);
    expect((await list()).items).toMatchObject([{ id, pinned: false }]);
  });

  it("refuses the other session's CSRF token", async () => {
    const other = await viewer.login();
    const res = await viewer.post(`/viewer/api/memories/${id}/forget`, session, {}, { "x-facta-csrf": other.csrf });
    expect(res.status).toBe(403);
    // The page renews its token on this code: another tab's login replaces the shared cookie.
    expect(res.json).toMatchObject({ error: { code: "bad_csrf" } });
  });

  it("refuses search without the CSRF token", async () => {
    expect((await viewer.post("/viewer/api/search", session, { query: "fact" }, { "x-facta-csrf": "" })).status).toBe(403);
  });
});
