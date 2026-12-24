import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createSqliteStore } from "../../../src/adapters/sqlite/index.ts";
import { apply } from "../../contract/harness.ts";
import { runStoreContract } from "../../contract/store.contract.ts";
import { remember } from "../../support/ops.ts";
import { useTempDirs } from "../../support/temp-dir.ts";

// Every contract group on a fresh SQLite file per store (not `:memory:`), the same code path the
// crash tests use. The vector index is the 768-dimension one the contract's vectors fit.
describe("SQLite store contract", () => {
  const tempDir = useTempDirs();
  runStoreContract(async () =>
    createSqliteStore({
      path: join(await tempDir(), "facta.db"),
      vectorIndex: { fingerprint: "fake-bow|768|v1", dimensions: 768 },
    }),
  );
});

describe("SQLite sync state across restarts", () => {
  const tempDir = useTempDirs();

  it("keeps envelopes, push states, held and rejected ops and the frontier after a reopen", async () => {
    const path = join(await tempDir(), "facta.db");
    const op = remember();
    const header = {
      v: 1 as const,
      opId: op.opId,
      hlc: op.hlc,
      deviceId: op.deviceId,
      syncGroupId: "BwcHBwcHBwcHBwcHBwcHBw",
      structureHash: "s".repeat(43),
      contentHash: "c".repeat(43),
      signature: "g".repeat(86),
    };
    const envelope = { header, structureCiphertext: new Uint8Array([1]), contentCiphertext: new Uint8Array([2]) };
    const held = {
      opId: op.opId,
      deviceId: op.deviceId,
      header,
      op,
      envelope,
      reason: { kind: "clock-ahead" as const, aheadMs: 5 },
      firstSeenAt: 1,
      nextAttemptAt: 2,
    };
    const rejected = { opId: op.opId, deviceId: op.deviceId, why: "conflict" as const, at: 3 };
    const first = await createSqliteStore({ path });
    await apply(first, op);
    await first.transact((tx) => {
      tx.sync.saveEnvelope(op.opId, envelope);
      tx.sync.setPushState([op.opId], "headers-pushed");
      tx.sync.putPending(held);
      tx.sync.recordRejected(rejected);
      tx.sync.setPullFrontier({ [op.deviceId]: op.hlc });
      tx.sync.setValue("k", "v");
    });
    await first.close();

    const second = await createSqliteStore({ path });
    try {
      expect(await second.sync.envelope(op.opId)).toEqual(envelope);
      expect((await second.sync.outbox(op.deviceId, 10))[0]?.state).toBe("headers-pushed");
      expect(await second.sync.pending()).toEqual([held]);
      expect(await second.sync.rejected(10)).toEqual([rejected]);
      expect(await second.sync.pullFrontier()).toEqual({ [op.deviceId]: op.hlc });
      expect(await second.sync.getValue("k")).toBe("v");
    } finally {
      await second.close();
    }
  });
});
