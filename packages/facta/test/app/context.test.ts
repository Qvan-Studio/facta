import { describe, expect, it } from "vitest";
import { context } from "../../src/app/index.ts";
import { MAX_DRIFT_MS } from "../../src/core/hlc.ts";
import { withMemoryReads, withUsage } from "../contract/memory-service/harness.ts";
import { CTX, SCOPE, makeService, rejectingTransact } from "./support.ts";

async function seeded() {
  const { deps, service } = makeService();
  const stored = await service.remember(CTX, { text: "Prefer small commits", scope: SCOPE, source: "agent" });
  return { deps, id: stored.id };
}

describe("context input validation", () => {
  it("rejects a bad scope, a missing scope and unknown fields", async () => {
    const { service } = makeService();
    await expect(service.context(CTX, { currentScope: "nope" as never })).rejects.toMatchObject({ field: "currentScope" });
    await expect(service.context(CTX, {} as never)).rejects.toMatchObject({ code: "invalid_input" });
    await expect(service.context(CTX, { currentScope: null, extra: 1 } as never)).rejects.toMatchObject({ code: "invalid_input" });
  });

  it("rejects a bad call context", async () => {
    const { service } = makeService();
    await expect(service.context({ agent: "" }, { currentScope: null })).rejects.toMatchObject({ field: "agent" });
  });
});

describe("context best-effort steps", () => {
  it("returns the text with usage_not_recorded when markSurfaced rejects, after the Touch committed", async () => {
    const { deps } = await seeded();
    const store = withUsage(deps.store, { markSurfaced: () => Promise.reject(new Error("disk full")) });
    const result = await context({ ...deps, store }, CTX, { currentScope: SCOPE });
    expect(result.includedIds).toHaveLength(1);
    expect(result.warnings).toEqual(["usage_not_recorded"]);
    expect((await deps.store.ops.since({}, 1000)).ops.filter((op) => op.structure.type === "touch/v1")).toHaveLength(1);
  });

  it("returns the text with touch_not_recorded when the Touch commit rejects, and retries the Touch next time", async () => {
    const { deps, id } = await seeded();
    const result = await context({ ...deps, store: rejectingTransact(deps.store, new Error("db busy")) }, CTX, {
      currentScope: SCOPE,
    });
    expect(result.text).toContain("Prefer small commits");
    expect(result.warnings).toEqual(["touch_not_recorded"]);
    expect((await deps.store.usage.usage([id])).get(id)?.lastSurfacedTouchAt).toBeNull();
    expect((await context(deps, CTX, { currentScope: SCOPE })).warnings).toEqual([]);
    expect((await deps.store.usage.usage([id])).get(id)?.lastSurfacedTouchAt).not.toBeNull();
  });

  it("turns a blocked clock into touch_not_recorded, not an error", async () => {
    const { deps } = await seeded();
    deps.clock.setWallMs(Date.UTC(2026, 0, 1) - MAX_DRIFT_MS - 60_000);
    const result = await context(deps, CTX, { currentScope: SCOPE });
    expect(result.includedIds).toHaveLength(1);
    expect(result.warnings).toEqual(["touch_not_recorded"]);
  });

  it("skips a candidate whose content is gone", async () => {
    const { deps } = await seeded();
    const real = await deps.store.memories.contextCandidates([SCOPE], 10);
    const store = withMemoryReads(deps.store, {
      contextCandidates: () => Promise.resolve(real.map((record) => ({ ...record, content: null }))),
    });
    expect(await context({ ...deps, store }, CTX, { currentScope: SCOPE })).toEqual({ text: "", includedIds: [], warnings: [] });
  });
});
