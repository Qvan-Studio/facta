import { describe, expect, it } from "vitest";
import { currentRecovery, epochsDropped, epochsWithoutWrap, orphanedEpochs } from "../../../src/core/trust/recovery.ts";
import { buildTrustedDevices } from "../../../src/core/trust.ts";
import type { Op } from "../../../src/core/op/types.ts";
import { addOp, DEVICE_A, DEVICE_B, epochOp, RECOVERY, removeOp, rotateOp } from "./ops.ts";

const E1 = "0194f7c2-0000-7000-8000-0000000000e1";
const E2 = "0194f7c2-0000-7000-8000-0000000000e2";
const SECOND = "S".repeat(43);
const THIRD = "T".repeat(43);

const given = { signPublicKey: RECOVERY, kemPublicKey: "kem-RRRR" };
const base = [addOp(1, DEVICE_A, RECOVERY), addOp(2, DEVICE_B, DEVICE_A)];
const replay = (ops: readonly Op[]) => buildTrustedDevices(ops, RECOVERY);
const current = (ops: readonly Op[]) => currentRecovery(ops, replay(ops), given);

describe("currentRecovery", () => {
  it("is what this device was given while there is no RecoveryRotate", () => {
    expect(current(base)).toEqual(given);
  });

  it("is the keys of the RecoveryRotate", () => {
    const ops = [...base, rotateOp(3, SECOND, DEVICE_A)];
    expect(current(ops)).toEqual({ signPublicKey: SECOND, kemPublicKey: "kem-SSSS" });
  });

  it("is the later one by order key of two concurrent rotations, in any input order", () => {
    const ops = [...base, rotateOp(5, THIRD, DEVICE_B), rotateOp(3, SECOND, DEVICE_A)];
    expect(current(ops).signPublicKey).toBe(THIRD);
    expect(current([...ops].reverse()).signPublicKey).toBe(THIRD);
  });

  it("leaves out a RecoveryRotate the replay ignored", () => {
    const ops = [...base, removeOp(3, DEVICE_B, DEVICE_A), rotateOp(4, SECOND, DEVICE_B)];
    expect(current(ops)).toEqual(given);
  });
});

describe("epochsWithoutWrap", () => {
  it("lists the accepted epochs with no accepted wrap to the key, in introduction order", () => {
    const ops = [
      ...base,
      epochOp(7, DEVICE_A, E2, [DEVICE_A]),
      epochOp(5, DEVICE_A, E1, [DEVICE_A, RECOVERY]),
      removeOp(8, DEVICE_B, DEVICE_A),
      epochOp(9, DEVICE_B, E2, [SECOND]), // ignored: B is removed
    ];
    expect(epochsWithoutWrap(ops, replay(ops), RECOVERY)).toEqual([E2]);
    expect(epochsWithoutWrap(ops, replay(ops), SECOND)).toEqual([E1, E2]);
  });
});

describe("epochsDropped", () => {
  it("names an epoch whose only KeyEpoch is dated after its author's removal", () => {
    const ops = [
      ...base,
      epochOp(3, DEVICE_A, E1, [DEVICE_A, DEVICE_B, RECOVERY]),
      epochOp(1_000_000, DEVICE_B, E2, [DEVICE_A, DEVICE_B, RECOVERY]),
    ];
    const after = [...ops, removeOp(10, DEVICE_B, DEVICE_A)];
    expect(epochsDropped(after, replay(ops), replay(after))).toEqual([E2]);
    expect(epochsDropped(ops, replay(ops), replay(ops))).toEqual([]);
  });
});

describe("orphanedEpochs", () => {
  const E3 = "0194f7c2-0000-7000-8000-0000000000e3";
  const ops = [
    ...base,
    epochOp(3, DEVICE_A, E1, [DEVICE_A, DEVICE_B, RECOVERY]),
    epochOp(4, DEVICE_B, E2, [DEVICE_A, DEVICE_B, RECOVERY]),
    epochOp(10, DEVICE_B, E3, [DEVICE_A, DEVICE_B, RECOVERY]),
  ];
  /** What the replay ignores once B's removal, known from its header only, counts. */
  const ignored = new Set(replay([...ops, removeOp(8, DEVICE_B, DEVICE_A)]).ignored);

  it("names only what a held removal will take away: not what was announced before it", () => {
    expect(orphanedEpochs(ops, replay(ops))).toEqual([]);
    expect(orphanedEpochs(ops, replay(ops), ignored)).toEqual([E3]);
  });

  it("leaves it once another KeyEpoch that stays names it", () => {
    const wrapped = [...ops, epochOp(11, DEVICE_A, E3, [DEVICE_A, RECOVERY])];
    expect(orphanedEpochs(wrapped, replay(wrapped), ignored)).toEqual([]);
  });
});
