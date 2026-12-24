import { describe, expect, it } from "vitest";
import { prune, WritesBlockedError } from "../../src/app/index.ts";
import { MAX_DRIFT_MS } from "../../src/core/hlc.ts";
import { DAY_MS } from "../../src/core/keeper.ts";
import { groupSetting, testDeviceId } from "../support/ops.ts";
import { apply } from "../contract/harness.ts";
import { CTX, SCOPE, makeService, rejectingTransact } from "./support.ts";

const WORDS = ["alpha", "beta", "gamma"];

async function seededOldChains() {
  const { deps, service } = makeService();
  const ids: string[] = [];
  for (const word of WORDS) ids.push((await service.remember(CTX, { text: `Note ${word}`, scope: SCOPE, source: "agent" })).id);
  deps.clock.advance(181 * DAY_MS);
  return { deps, service, ids };
}

describe("prune", () => {
  it("rejects a bad call context", async () => {
    const { service } = makeService();
    await expect(service.prune({ agent: "Bad Agent" })).rejects.toMatchObject({ code: "invalid_input", field: "agent" });
  });

  it("stops at the op cap, reports more, and a second run finishes the rest", async () => {
    const { deps, ids } = await seededOldChains();
    const first = await prune(deps, CTX, { maxOps: 2 });
    expect(first.expired).toHaveLength(2);
    expect(first.more).toBe(true);
    const second = await prune(deps, CTX, { maxOps: 2 });
    expect(second.expired).toHaveLength(1);
    expect(second.more).toBe(false);
    expect([...first.expired, ...second.expired].sort()).toEqual([...ids].sort());
  });

  it("reports more: false when the work fits exactly in the cap", async () => {
    const { deps } = await seededOldChains();
    const result = await prune(deps, CTX, { maxOps: WORDS.length });
    expect(result).toMatchObject({ more: false });
    expect(result.expired).toHaveLength(WORDS.length);
  });

  it("asks the log gate inside every Expire's transaction, and writes nothing more once it closes", async () => {
    const { deps, ids } = await seededOldChains();
    let asked = 0;
    const result = await prune({ ...deps, logGate: async () => () => (asked += 1) === 1 }, CTX);
    expect(result.expired).toHaveLength(1);
    expect(ids).toContain(result.expired[0]);
    expect([asked, result.trimmed, result.more]).toEqual([2, [], false]);
  });

  it("counts expires and trims against the same cap", async () => {
    const { deps, service } = makeService();
    const manual = await service.remember(CTX, { text: "Use pnpm", scope: SCOPE, source: "manual" });
    await service.update(CTX, { id: manual.id, text: "Use bun", source: "manual" });
    await service.remember(CTX, { text: "Doomed", scope: SCOPE, source: "agent" });
    await apply(deps.store, groupSetting("trim", { at: Date.UTC(2026, 0, 1) + 1, device: testDeviceId("dev-b") }));
    deps.clock.advance(181 * DAY_MS);
    const first = await prune(deps, CTX, { maxOps: 1 });
    expect(first).toMatchObject({ trimmed: [], more: true });
    expect(first.expired).toHaveLength(1);
    const second = await prune(deps, CTX, { maxOps: 1 });
    expect(second).toEqual({ expired: [], trimmed: [manual.id], more: false });
  });

  it("throws a failed commit and stops the run", async () => {
    const { deps } = await seededOldChains();
    const error = new Error("db busy");
    await expect(prune({ ...deps, store: rejectingTransact(deps.store, error) }, CTX)).rejects.toBe(error);
  });

  it("throws WritesBlockedError when the clock is blocked", async () => {
    const { deps, service } = await seededOldChains();
    await service.remember(CTX, { text: "Fresh note", scope: SCOPE, source: "agent" }); // HLC moves to now
    deps.clock.setWallMs(deps.clock.wallMs() - MAX_DRIFT_MS - 60_000); // the old chains are still past the window
    await expect(prune(deps, CTX)).rejects.toBeInstanceOf(WritesBlockedError);
  });
});
