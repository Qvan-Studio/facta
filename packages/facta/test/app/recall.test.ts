import { describe, expect, it } from "vitest";
import { recall } from "../../src/app/index.ts";
import { MAX_DRIFT_MS } from "../../src/core/hlc.ts";
import { withUsage } from "../contract/memory-service/harness.ts";
import { CTX, SCOPE, makeService, rejectingTransact } from "./support.ts";

const query = { query: "linter commit", currentScope: SCOPE } as const;
const TEXT = "Run the linter before every commit";

describe("recall input validation", () => {
  it("rejects a limit of 0 and 51", async () => {
    const { service } = makeService();
    for (const limit of [0, 51, 1.5]) {
      await expect(service.recall(CTX, { ...query, limit })).rejects.toMatchObject({ code: "invalid_input", field: "limit" });
    }
  });

  it("accepts the limit bounds 1 and 50", async () => {
    const { service } = makeService();
    for (const limit of [1, 50]) await expect(service.recall(CTX, { ...query, limit })).resolves.toMatchObject({ memories: [] });
  });

  it("rejects an empty or over-long query", async () => {
    const { service } = makeService();
    await expect(service.recall(CTX, { ...query, query: "" })).rejects.toMatchObject({ field: "query" });
    await expect(service.recall(CTX, { ...query, query: "a".repeat(4097) })).rejects.toMatchObject({ field: "query" });
  });

  it("rejects a bad scope, bad scopes list, and unknown fields", async () => {
    const { service } = makeService();
    await expect(service.recall(CTX, { ...query, currentScope: "repo:nope" as never })).rejects.toMatchObject({
      field: "currentScope",
    });
    await expect(service.recall(CTX, { ...query, scopes: ["nope" as never] })).rejects.toMatchObject({ field: "scopes.0" });
    await expect(service.recall(CTX, { ...query, scopes: [] })).rejects.toMatchObject({ field: "scopes" });
    await expect(service.recall(CTX, { ...query, extra: 1 } as never)).rejects.toMatchObject({ code: "invalid_input" });
  });

  it("rejects a bad call context", async () => {
    const { service } = makeService();
    await expect(service.recall({ agent: "Bad Agent" }, query)).rejects.toMatchObject({ field: "agent" });
  });
});

describe("recall best-effort steps", () => {
  async function seeded() {
    const { deps, service } = makeService();
    await service.remember(CTX, { text: TEXT, scope: SCOPE, source: "agent" });
    return deps;
  }

  it("returns results with usage_not_recorded when recordUsage rejects", async () => {
    const raw = await seeded();
    const store = withUsage(raw.store, { recordUsage: () => Promise.reject(new Error("disk full")) });
    const result = await recall({ ...raw, store }, CTX, query);
    expect(result.memories).toHaveLength(1);
    expect(result.warnings).toEqual(["usage_not_recorded"]);
  });

  it("ranks without usage and warns when the usage read rejects", async () => {
    const raw = await seeded();
    const store = withUsage(raw.store, { usage: () => Promise.reject(new Error("locked")) });
    const result = await recall({ ...raw, store }, CTX, query);
    expect(result.memories).toHaveLength(1);
    expect(result.warnings).toContain("usage_not_recorded");
  });

  it("returns results with touch_not_recorded when the Touch commit rejects, and leaves usage for the retry", async () => {
    const raw = await seeded();
    const store = rejectingTransact(raw.store, new Error("db busy"));
    const result = await recall({ ...raw, store }, CTX, query);
    expect(result.memories).toHaveLength(1);
    expect(result.warnings).toEqual(["touch_not_recorded"]);
    const id = result.memories[0]?.id ?? "";
    expect((await raw.store.usage.usage([id])).get(id)?.useCount).toBe(0);
    // The next recall (writes working again) emits the Touch it missed.
    const retry = await recall(raw, CTX, query);
    expect(retry.warnings).toEqual([]);
    expect((await raw.store.ops.since({}, 1000)).ops.filter((op) => op.structure.type === "touch/v1")).toHaveLength(1);
  });

  it("turns a blocked clock into touch_not_recorded, not an error", async () => {
    const raw = await seeded();
    raw.clock.setWallMs(Date.UTC(2026, 0, 1) - MAX_DRIFT_MS - 60_000);
    const result = await recall(raw, CTX, query);
    expect(result.memories).toHaveLength(1);
    expect(result.warnings).toEqual(["touch_not_recorded"]);
  });
});
