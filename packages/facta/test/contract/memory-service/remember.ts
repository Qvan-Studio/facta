import { describe, expect, it } from "vitest";
import { CTX, fakeGithubToken, OTHER_SCOPE, SCOPE, useService, type MakeStore } from "./harness.ts";

export function rememberContract(makeStore: MakeStore): void {
  describe("remember", () => {
    const open = useService(makeStore);

    it("creates a head readable by get", async () => {
      const { service, store } = await open();
      const result = await service.remember(CTX, { text: "Use pnpm in this repo", scope: SCOPE, source: "agent" });
      expect(result).toMatchObject({ action: "created", revisedId: null, related: [], redactions: [], warnings: [] });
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
  });
}
