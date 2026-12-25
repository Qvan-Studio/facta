import { describe, expect, it } from "vitest";
import { currentEpoch, keyEpochViews, needsRekey } from "../../../src/core/trust/epochs.ts";
import { buildTrustedDevices } from "../../../src/core/trust.ts";
import type { Op } from "../../../src/core/op/types.ts";
import { DEVICE_A, DEVICE_B, RECOVERY, epochOp, addOp, removeOp, rotateOp } from "./ops.ts";

const E1 = "0194f7c2-0000-7000-8000-0000000000e1";
const E2 = "0194f7c2-0000-7000-8000-0000000000e2";
const E3 = "0194f7c2-0000-7000-8000-0000000000e3";

const all = (): boolean => true;
const choose = (ops: readonly Op[], canOpen: (id: string) => boolean = all): string | null =>
  currentEpoch(keyEpochViews(ops, buildTrustedDevices(ops, RECOVERY)), canOpen);

const base = [addOp(1, DEVICE_A, RECOVERY), epochOp(2, DEVICE_A, E1)];

describe("currentEpoch", () => {
  it("is null without a KeyEpoch", () => {
    expect(choose([base[0] as Op])).toBeNull();
  });

  it("takes the introduction with the highest order key, in any input order", () => {
    const ops = [...base, epochOp(5, DEVICE_A, E2)];
    expect(choose(ops)).toBe(E2);
    expect(choose([...ops].reverse())).toBe(E2);
  });

  it("breaks a tie of two concurrent epochs by the order key", () => {
    const ops = [...base, addOp(3, DEVICE_B, DEVICE_A), epochOp(6, DEVICE_A, E2), epochOp(6, DEVICE_B, E3)];
    expect(choose(ops)).toBe(DEVICE_A < DEVICE_B ? E3 : E2);
  });

  it("is not moved by a re-wrap of an earlier epoch", () => {
    const ops = [...base, epochOp(5, DEVICE_A, E2), epochOp(9, DEVICE_A, E1)];
    expect(choose(ops)).toBe(E2);
  });

  it("skips an epoch this device cannot open", () => {
    const ops = [...base, epochOp(5, DEVICE_A, E2)];
    expect(choose(ops, (id) => id === E1)).toBe(E1);
    expect(choose(ops, () => false)).toBeNull();
  });

  it("ignores a KeyEpoch from a signer that is not trusted", () => {
    const stranger = epochOp(7, DEVICE_B, E2);
    expect(choose([...base, stranger])).toBe(E1);
  });

  it("ignores a KeyEpoch from a removed device", () => {
    const ops = [...base, addOp(3, DEVICE_B, DEVICE_A), removeOp(4, DEVICE_B, DEVICE_A), epochOp(7, DEVICE_B, E2)];
    expect(choose(ops)).toBe(E1);
  });

  it("does not let an unauthorized earlier op claim to introduce an epoch", () => {
    const ops = [...base, epochOp(1, DEVICE_B, E3), epochOp(5, DEVICE_A, E2), epochOp(8, DEVICE_A, E3)];
    expect(choose(ops)).toBe(E3);
  });
});

const DEVICE_C = "C".repeat(43);
const DEVICE_D = "D".repeat(43);
const NEXT_RECOVERY = "S".repeat(43);

const viewsOf = (ops: readonly Op[]) => {
  const trust = buildTrustedDevices(ops, RECOVERY);
  return { trust, views: keyEpochViews(ops, trust) };
};
const holdersOf = (ops: readonly Op[], epochId: string): readonly string[] =>
  viewsOf(ops).views.find((view) => view.epochId === epochId)?.holders ?? [];
const dirty = (ops: readonly Op[], epochId: string): boolean => {
  const { trust, views } = viewsOf(ops);
  return needsRekey(epochId, views, trust);
};

describe("holders of an epoch", () => {
  it("are the recipients of every KeyEpoch naming it and the devices added after it", () => {
    const ops = [
      addOp(1, DEVICE_A, RECOVERY),
      addOp(2, DEVICE_B, DEVICE_A),
      epochOp(3, DEVICE_A, E1, [DEVICE_A, RECOVERY]),
      addOp(4, DEVICE_C, DEVICE_A),
      epochOp(5, DEVICE_A, E1, [DEVICE_D]),
    ];
    const expected = [DEVICE_A, DEVICE_C, DEVICE_D, RECOVERY].sort();

    expect(holdersOf(ops, E1)).toEqual(expected);
    // The same list on every view of the epoch, and B (added before it, never wrapped to) is not on it.
    expect(viewsOf(ops).views.map((view) => view.holders)).toEqual([expected, expected]);
  });

  it("leave out an add the replay ignored", () => {
    const ops = [...base, addOp(3, DEVICE_B, DEVICE_C)];
    expect(holdersOf(ops, E1)).toEqual([DEVICE_A]);
  });
});

describe("holders of an epoch whose first KeyEpoch the replay ignores", () => {
  // C was never trusted, so its KeyEpoch at 3 is ignored; A wraps the same epoch again at 5.
  const repaired = [
    addOp(1, DEVICE_A, RECOVERY),
    addOp(2, DEVICE_B, DEVICE_A),
    epochOp(3, DEVICE_C, E1, [DEVICE_D]),
    epochOp(5, DEVICE_A, E1, [DEVICE_A, DEVICE_B, RECOVERY]),
  ];

  it("include that KeyEpoch's author and recipients, so the epoch needs a re-key", () => {
    expect(holdersOf(repaired, E1)).toEqual([DEVICE_A, DEVICE_B, DEVICE_C, DEVICE_D, RECOVERY].sort());
    expect(dirty(repaired, E1)).toBe(true);
  });

  it("leave out every later ignored KeyEpoch, which any device that reaches a relay could write", () => {
    const ops = [...base, epochOp(5, DEVICE_C, E1, [DEVICE_D])];
    expect(holdersOf(ops, E1)).toEqual([DEVICE_A]);
    expect(dirty(ops, E1)).toBe(false);
  });
});

describe("needsRekey", () => {
  const three = [
    addOp(1, DEVICE_A, RECOVERY),
    addOp(2, DEVICE_B, DEVICE_A),
    addOp(3, DEVICE_C, DEVICE_A),
    epochOp(4, DEVICE_A, E1, [DEVICE_A, DEVICE_B, DEVICE_C, RECOVERY]),
  ];

  it("is false while every holder is trusted or the recovery key, and for an unknown epoch", () => {
    expect(dirty(three, E1)).toBe(false);
    expect(dirty(three, E2)).toBe(false);
  });

  it("is true after a removal alone, and false once a new epoch leaves the device out", () => {
    const removed = [...three, removeOp(5, DEVICE_C, DEVICE_A)];
    expect(dirty(removed, E1)).toBe(true);
    expect(dirty([...removed, epochOp(6, DEVICE_A, E2, [DEVICE_A, DEVICE_B, RECOVERY])], E2)).toBe(false);
  });

  const four = [
    addOp(1, DEVICE_A, RECOVERY),
    addOp(2, DEVICE_B, DEVICE_A),
    addOp(3, DEVICE_C, DEVICE_A),
    addOp(4, DEVICE_D, DEVICE_A),
  ];
  const aRemovesC = (at: number) => [
    removeOp(at, DEVICE_C, DEVICE_A),
    epochOp(at + 1, DEVICE_A, E2, [DEVICE_A, DEVICE_B, DEVICE_D, RECOVERY]),
  ];
  const bRemovesD = (at: number) => [
    removeOp(at, DEVICE_D, DEVICE_B),
    epochOp(at + 1, DEVICE_B, E3, [DEVICE_A, DEVICE_B, DEVICE_C, RECOVERY]),
  ];

  it.each([
    ["A first", [...aRemovesC(10), ...bRemovesD(20)], E3],
    ["B first", [...bRemovesD(10), ...aRemovesC(20)], E2],
  ])("converges when two devices remove two others concurrently (%s)", (_name, both, later) => {
    const ops = [...four, ...both];
    expect(choose(ops)).toBe(later);
    expect(dirty(ops, later)).toBe(true);
    for (const author of [DEVICE_A, DEVICE_B]) {
      const extra = [...ops, epochOp(30, author, E1, [DEVICE_A, DEVICE_B, RECOVERY])];
      expect(choose(extra)).toBe(E1);
      expect(dirty(extra, E1)).toBe(false);
      expect(holdersOf(extra, E1)).toEqual([DEVICE_A, DEVICE_B, RECOVERY].sort());
    }
  });

  it("is true when a rotated-out recovery key holds the epoch", () => {
    const ops = [...base, epochOp(3, DEVICE_A, E2, [DEVICE_A, RECOVERY]), rotateOp(4, NEXT_RECOVERY, DEVICE_A)];
    expect(dirty(ops, E2)).toBe(true);
  });

  it("ignores a removed device's KeyEpoch dated far in the future", () => {
    const ops = [
      ...three,
      removeOp(5, DEVICE_C, DEVICE_A),
      epochOp(1_000_000, DEVICE_C, E2, [DEVICE_C]),
    ];
    expect(choose(ops)).toBe(E1);
  });
});
