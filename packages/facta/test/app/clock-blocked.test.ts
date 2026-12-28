import { describe, expect, it } from "vitest";
import { WritesBlockedError } from "../../src/app/index.ts";
import { MAX_DRIFT_MS } from "../../src/core/hlc.ts";
import { CTX, makeDeps, makeService, SCOPE } from "./support.ts";
import { createMemoryService } from "../../src/app/index.ts";

describe("clock drift", () => {
  it("surfaces ClockAheadError as WritesBlockedError and writes nothing", async () => {
    const deps = makeDeps();
    const service = createMemoryService(deps);
    await service.remember(CTX, { text: "Use pnpm in this repo", scope: SCOPE, source: "agent" });
    const before = await deps.store.ops.since({}, 1000);
    deps.clock.setWallMs(Date.UTC(2026, 0, 1) - MAX_DRIFT_MS - 60_000);

    const error = await service.remember(CTX, { text: "Prefer small commits", scope: SCOPE, source: "agent" }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(WritesBlockedError);
    expect(error).toMatchObject({ code: "writes_blocked" });
    expect((error as WritesBlockedError).aheadMs).toBeGreaterThan(MAX_DRIFT_MS);
    expect((error as Error).message).toContain("facta device reset");
    expect(await deps.store.ops.since({}, 1000)).toEqual(before);
  });

  it.each([
    ["min", 60_000, 90_000],
    ["hour", 3_600_000, 5_400_000],
    ["day", 86_400_000, 30 * 86_400_000 + 1],
  ])("writes again after the wait the message gives, in %s", async (unit, unitMs, waitMs) => {
    const { service, deps } = makeService();
    await service.remember(CTX, { text: "Use pnpm in this repo", scope: SCOPE, source: "agent" });
    deps.clock.setWallMs(Date.UTC(2026, 0, 1) - MAX_DRIFT_MS - waitMs);
    const write = () => service.remember(CTX, { text: "Prefer small commits", scope: SCOPE, source: "agent" });
    const error = (await write().catch((e: unknown) => e)) as Error;
    const count = Number(new RegExp(`in about (\\d+) ${unit}s?\\.`).exec(error.message)?.[1]);
    expect(count).toBeGreaterThan(0);

    deps.clock.advance((count - 1) * unitMs);
    await expect(write()).rejects.toBeInstanceOf(WritesBlockedError);
    deps.clock.advance(unitMs);
    await expect(write()).resolves.toMatchObject({ id: expect.any(String) });
  });

  it("blocks forget, pin and update the same way", async () => {
    const { service, deps } = makeService();
    const first = await service.remember(CTX, { text: "Use pnpm in this repo", scope: SCOPE, source: "agent" });
    deps.clock.setWallMs(Date.UTC(2026, 0, 1) - MAX_DRIFT_MS - 60_000);
    await expect(service.forget(CTX, { id: first.id })).rejects.toBeInstanceOf(WritesBlockedError);
    await expect(service.pin(CTX, { id: first.id, value: true })).rejects.toBeInstanceOf(WritesBlockedError);
    await expect(service.update(CTX, { id: first.id, text: "x", source: "agent" })).rejects.toBeInstanceOf(WritesBlockedError);
  });
});
