import { describe, expect, it } from "vitest";
import { createMemoryService } from "../../../src/app/index.ts";
import {
  CTX,
  failingEmbedder,
  fakeGithubToken,
  OTHER_SCOPE,
  SCOPE,
  useService,
  withMemoryReads,
  type MakeStore,
} from "./harness.ts";

export function rememberContract(makeStore: MakeStore): void {
  describe("remember", () => {
    const open = useService(makeStore);

    it("creates a head readable by get", async () => {
      const { service, store } = await open();
      const result = await service.remember(CTX, { text: "Use pnpm in this repo", scope: SCOPE, source: "agent" });
      expect(result).toMatchObject({ action: "created", revisedId: null, related: [], similar: [], redactions: [], warnings: [] });
      const record = await store.memories.get(result.id);
      expect(record).toMatchObject({ status: "live", headId: result.id, pinned: false, source: "agent" });
      expect(record?.content).toMatchObject({ text: "Use pnpm in this repo", scope: SCOPE, kind: "fact", tags: [] });
    });

    it("revises a near-duplicate in the same scope into a two-version chain", async () => {
      const { service, store } = await open();
      const first = await service.remember(CTX, {
        text: "Use pnpm in this repo",
        scope: SCOPE,
        tags: ["tooling"],
        source: "manual",
      });
      const second = await service.remember(CTX, {
        text: "use pnpm in this repo!",
        scope: SCOPE,
        tags: ["build"],
        source: "agent",
      });
      expect(second).toMatchObject({ action: "revised", revisedId: first.id });
      const heads = await store.memories.heads({ scopes: [SCOPE] }, { limit: 200 });
      expect(heads.items.map((r) => r.id)).toEqual([second.id]);
      expect((await store.memories.chain(second.id)).map((r) => r.id).sort()).toEqual([first.id, second.id].sort());
      const head = await store.memories.get(second.id);
      expect(head?.content?.tags).toEqual(["build", "tooling"]);
      expect(head?.source).toBe("manual");
      expect((await store.memories.get(first.id))?.status).toBe("superseded");
    });

    it("keeps the same text in another scope as a second memory", async () => {
      const { service, store } = await open();
      const a = await service.remember(CTX, { text: "Use pnpm in this repo", scope: SCOPE, source: "agent" });
      const b = await service.remember(CTX, { text: "Use pnpm in this repo", scope: OTHER_SCOPE, source: "agent" });
      expect(b.action).toBe("created");
      expect(b.id).not.toBe(a.id);
      const heads = await store.memories.heads({}, { limit: 200 });
      expect(heads.items).toHaveLength(2);
    });

    it("reports a related memory without merging it", async () => {
      const { service, store } = await open();
      // 8 of 9 words shared: cosine about 0.89 under the fake embedder, well inside the related band
      // [RELATED_SIMILARITY, DEDUP_SIMILARITY), so float32 (SQLite) and float64 (in-memory) agree.
      const a = await service.remember(CTX, { text: "Use pnpm in this repo for installs and builds", scope: SCOPE, source: "agent" });
      const b = await service.remember(CTX, { text: "Use pnpm in this repository for installs and builds", scope: SCOPE, source: "agent" });
      expect(b).toMatchObject({ action: "created", related: [a.id] });
      expect((await store.memories.heads({}, { limit: 200 })).items).toHaveLength(2);
    });

    it("redacts a secret before any op or record exists", async () => {
      const { service, store } = await open();
      const token = fakeGithubToken();
      const result = await service.remember(CTX, {
        text: `Deploy with token ${token} from CI`,
        scope: SCOPE,
        source: "agent",
      });
      expect(result.redactions.length).toBeGreaterThan(0);
      const record = await store.memories.get(result.id);
      expect(JSON.stringify(record)).not.toContain(token);
      expect(record?.content?.text).toContain("[REDACTED:");
      const { ops } = await store.ops.since({}, 1000);
      expect(ops.length).toBeGreaterThan(0);
      expect(JSON.stringify(ops)).not.toContain(token);
    });

    it("writes the caller's agent and session into the content origin", async () => {
      const { service, store } = await open();
      const result = await service.remember(
        { agent: "codex", sessionId: "s-9" },
        { text: "Use pnpm in this repo", scope: SCOPE, source: "agent" },
      );
      expect((await store.memories.get(result.id))?.content?.origin).toEqual({ agent: "codex", sessionId: "s-9" });
      const noSession = await service.remember(
        { agent: "cli" },
        { text: "Run lint before pushing", scope: SCOPE, source: "manual" },
      );
      expect((await store.memories.get(noSession.id))?.content?.origin).toEqual({ agent: "cli" });
    });

    it("keeps 16 of 20 tags and warns", async () => {
      const { service, store } = await open();
      const tags = Array.from({ length: 20 }, (_, i) => `tag-${String(i).padStart(2, "0")}`);
      const result = await service.remember(CTX, { text: "Use pnpm in this repo", scope: SCOPE, tags, source: "agent" });
      expect(result.warnings).toContain("tags_dropped");
      expect((await store.memories.get(result.id))?.content?.tags).toHaveLength(16);
    });

    it("uses the given kind, and a revise without a kind keeps the earlier one", async () => {
      const { service, store } = await open();
      const a = await service.remember(CTX, { text: "Use pnpm in this repo", scope: SCOPE, kind: "convention", source: "agent" });
      const b = await service.remember(CTX, { text: "Use pnpm in this repo", scope: SCOPE, source: "agent" });
      expect(b.action).toBe("revised");
      expect((await store.memories.get(a.id))?.content?.kind).toBe("convention");
      expect((await store.memories.get(b.id))?.content?.kind).toBe("convention");
    });

    // One changed word out of five is cosine 0.8 under the fake embedder: similar, not a duplicate.
    const BASE = "Use pnpm in this repo";
    const REWORDED = "Use pnpm in this repository";
    const note = (text: string, scope: typeof SCOPE | typeof OTHER_SCOPE = SCOPE) =>
      ({ text, scope, source: "agent" }) as const;

    it("returns a similar memory with its text and still saves the new one", async () => {
      const { service, store } = await open();
      const first = await service.remember(CTX, note(BASE));
      const second = await service.remember(CTX, note(REWORDED));
      expect(second).toMatchObject({ action: "created", similar: [{ id: first.id, text: BASE }] });
      expect((await store.memories.get(second.id))?.status).toBe("live");
    });

    it("returns at most 3 similar memories", async () => {
      const { service } = await open();
      for (const last of ["repo", "tree", "folder", "project"]) await service.remember(CTX, note(`Use pnpm in this ${last}`));
      expect((await service.remember(CTX, note(REWORDED))).similar).toHaveLength(3);
    });

    it("leaves out another scope's memory and a forgotten one", async () => {
      const { service } = await open();
      await service.remember(CTX, note(BASE, OTHER_SCOPE));
      const gone = await service.remember(CTX, note("Use pnpm in this tree"));
      await service.forget(CTX, { id: gone.id });
      expect((await service.remember(CTX, note(REWORDED))).similar).toEqual([]);
    });

    it("returns no similar memories when the new one was merged", async () => {
      const { service } = await open();
      await service.remember(CTX, note(BASE));
      await service.remember(CTX, note(REWORDED));
      expect(await service.remember(CTX, note(BASE))).toMatchObject({ action: "revised", similar: [] });
    });

    it("returns no similar memories when the embedder fails", async () => {
      const { service, deps } = await open();
      await service.remember(CTX, note(BASE));
      const broken = createMemoryService({ ...deps, embedder: failingEmbedder() });
      expect(await broken.remember(CTX, note(REWORDED))).toMatchObject({ action: "created", similar: [] });
    });

    it("skips a similar memory whose content is gone", async () => {
      const { service } = await open({
        wrapStore: (store) => withMemoryReads(store, { get: () => Promise.resolve(null) }),
      });
      await service.remember(CTX, note(BASE));
      expect(await service.remember(CTX, note(REWORDED))).toMatchObject({ action: "created", similar: [] });
    });

    it("saves nothing when reading a similar memory fails, so an error never hides a saved memory", async () => {
      const { service, store } = await open({
        wrapStore: (inner) => withMemoryReads(inner, { get: () => Promise.reject(new Error("read failed")) }),
      });
      await service.remember(CTX, note(BASE));
      await expect(service.remember(CTX, note(REWORDED))).rejects.toThrow("read failed");
      expect((await store.memories.heads({}, { limit: 200 })).items).toHaveLength(1);
    });
  });
}
