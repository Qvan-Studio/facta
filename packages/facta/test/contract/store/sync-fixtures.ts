import { it } from "vitest";
import type { Envelope, PendingEntry, Store } from "../../../src/core/ports/index.ts";
import type { Op } from "../../../src/core/op/types.ts";
import { testDeviceId } from "../../support/ops.ts";

export const ME = testDeviceId("dev-a");
export const OTHER = testDeviceId("dev-b");

/** Made up: a store keeps headers as given, it never checks them. */
export function envelopeOf(op: Op, content: Uint8Array | null = new Uint8Array([4, 5])): Envelope {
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
  return { header, structureCiphertext: new Uint8Array([1, 2, 3]), contentCiphertext: content };
}

export function pendingOf(op: Op, extra: Partial<PendingEntry> = {}): PendingEntry {
  const { header } = envelopeOf(op);
  return {
    opId: op.opId,
    deviceId: op.deviceId,
    header,
    op: null,
    envelope: null,
    reason: { kind: "unknown-signer" },
    firstSeenAt: 10,
    nextAttemptAt: 20,
    ...extra,
  };
}

export const outboxIds = async (store: Store, limit = 100): Promise<string[]> =>
  (await store.sync.outbox(ME, limit)).map((entry) => entry.opId);
