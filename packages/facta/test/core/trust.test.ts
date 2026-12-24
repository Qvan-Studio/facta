import { loadGolden } from "@qvan-studio/facta-protocol/testing";
import * as fc from "fast-check";
import { beforeEach, describe, expect, it } from "vitest";
import type { OpHeader } from "../../src/core/op/header.ts";
import type { Op } from "../../src/core/op/types.ts";
import { buildTrustedDevices, trustFromHeaders } from "../../src/core/trust.ts";
import { deviceAdd, deviceRemove, keyEpoch, recoveryRotate, remember, resetOpBuilders } from "../support/ops.ts";
import { testDeviceId } from "../support/ops.ts";

beforeEach(resetOpBuilders);

const G = testDeviceId("recovery-genesis");
const R2 = testDeviceId("recovery-second");
const d1 = testDeviceId("dev-1");
const d2 = testDeviceId("dev-2");
const d3 = testDeviceId("dev-3");
const stranger = testDeviceId("stranger");

/** The first DeviceAdd: authored by the new device, signed by the recovery key. */
const first = (key: string, at: number, signer = G) => deviceAdd(key, { at, device: key, signer });

describe("buildTrustedDevices", () => {
  it("starts with only the genesis recovery key as a known signer", () => {
    expect(buildTrustedDevices([], G)).toEqual({ recoveryKey: G, knownSigners: [G], trusted: [], ignored: [] });
  });

  it("builds a chain of adds: recovery adds d1, d1 adds d2, d2 adds d3", () => {
    const ops = [first(d1, 1000), deviceAdd(d2, { at: 2000, device: d1 }), deviceAdd(d3, { at: 3000, device: d2 })];
    const state = buildTrustedDevices(ops, G);
    expect(state.trusted).toEqual([d1, d2, d3].sort());
    expect(state.knownSigners).toEqual([G, d1, d2, d3].sort());
    expect(state.ignored).toEqual([]);
  });

  it("ignores an add by an unknown signer", () => {
    const bad = deviceAdd(d2, { at: 2000, device: stranger });
    const state = buildTrustedDevices([first(d1, 1000), bad], G);
    expect(state.trusted).toEqual([d1]);
    expect(state.ignored).toEqual([bad.opId]);
    expect(state.knownSigners).not.toContain(d2);
  });

  it("removes a device, and re-adds it later", () => {
    const ops = [first(d1, 1000), first(d2, 1500), deviceRemove(d2, { at: 2000, device: d1 })];
    expect(buildTrustedDevices(ops, G).trusted).toEqual([d1]);
    const readded = [...ops, deviceAdd(d2, { at: 3000, device: d1 })];
    expect(buildTrustedDevices(readded, G).trusted).toEqual([d1, d2].sort());
  });

  it("lets a device remove itself", () => {
    const ops = [first(d1, 1000), deviceRemove(d1, { at: 2000, device: d1 })];
    const state = buildTrustedDevices(ops, G);
    expect(state.trusted).toEqual([]);
    expect(state.ignored).toEqual([]);
    expect(state.knownSigners).toEqual([G, d1].sort());
  });

  it("ignores an add authored by a device after it was removed, but keeps admitting its subject", () => {
    const late = deviceAdd(d3, { at: 3000, device: d2 });
    const ops = [first(d1, 1000), first(d2, 1500), deviceRemove(d2, { at: 2000, device: d1 }), late];
    const state = buildTrustedDevices(ops, G);
    expect(state.trusted).toEqual([d1]);
    expect(state.ignored).toEqual([late.opId]);
    expect(state.knownSigners).toContain(d3);
  });

  it("ignores a KeyEpoch signed by the recovery key and accepts one by a trusted device", () => {
    const byRecovery = keyEpoch([d1], { at: 2000, device: d1, signer: G });
    const byDevice = keyEpoch([d1], { at: 3000, device: d1 });
    const state = buildTrustedDevices([first(d1, 1000), byRecovery, byDevice], G);
    expect(state.ignored).toEqual([byRecovery.opId]);
    expect(state.trusted).toEqual([d1]);
  });

  it("ignores a KeyEpoch by a device that is not trusted", () => {
    const epoch = keyEpoch([d1], { at: 2000, device: stranger });
    expect(buildTrustedDevices([first(d1, 1000), epoch], G).ignored).toEqual([epoch.opId]);
  });

  it("after a RecoveryRotate the old recovery key no longer authorizes; the new one does", () => {
    const rotate = recoveryRotate(R2, { at: 2000, device: d1, signer: G });
    const byOld = first(d2, 3000, G);
    const byNew = first(d3, 4000, R2);
    const state = buildTrustedDevices([first(d1, 1000), rotate, byOld, byNew], G);
    expect(state.recoveryKey).toBe(R2);
    expect(state.trusted).toEqual([d1, d3].sort());
    expect(state.ignored).toEqual([byOld.opId]);
    expect(state.knownSigners).toEqual([G, R2, d1, d2, d3].sort());
  });

  it("ignores a RecoveryRotate signed by a stranger", () => {
    const rotate = recoveryRotate(R2, { at: 2000, device: stranger });
    const state = buildTrustedDevices([first(d1, 1000), rotate], G);
    expect(state.recoveryKey).toBe(G);
    expect(state.ignored).toEqual([rotate.opId]);
    expect(state.knownSigners).not.toContain(R2);
  });

  it("ignores an add signed by a removed key, though its subject becomes a known signer", () => {
    const removed = deviceRemove(d2, { at: 2000, device: d1 });
    const late = deviceAdd(d3, { at: 3000, device: d2 });
    const state = buildTrustedDevices([first(d1, 1000), first(d2, 1500), removed, late], G);
    expect(state.ignored).toEqual([late.opId]);
    expect(state.trusted).not.toContain(d3);
    // knownSigners only grows: a client would apply d3's ops if a relay passed them on. The relay
    // refuses that push, because d3 was never trusted.
    expect(state.knownSigners).toContain(d3);
  });

  it("ignores an add signed by the old recovery key after a rotation", () => {
    const rotate = recoveryRotate(R2, { at: 2000, device: d1 });
    const late = first(d2, 3000, G);
    const state = buildTrustedDevices([first(d1, 1000), rotate, late], G);
    expect(state.ignored).toEqual([late.opId]);
    expect(state.trusted).toEqual([d1]);
  });

  it("skips ops that are not trust ops", () => {
    const state = buildTrustedDevices([first(d1, 1000), remember({}, { at: 1500, device: d1 })], G);
    expect(state.ignored).toEqual([]);
    expect(state.trusted).toEqual([d1]);
  });

  it("does not mutate its input", () => {
    const ops = Object.freeze([first(d2, 2000), first(d1, 1000)]);
    expect(() => buildTrustedDevices(ops, G)).not.toThrow();
  });
});

describe("knownSigners", () => {
  const fixtureOps = [
    first(d1, 1000),
    deviceAdd(d2, { at: 2000, device: d1 }),
    deviceAdd(d3, { at: 3000, device: d2 }),
    deviceRemove(d2, { at: 3500, device: d1 }),
    deviceAdd(stranger, { at: 4000, device: testDeviceId("nobody") }),
    recoveryRotate(R2, { at: 5000, device: d1, signer: G }),
    first(testDeviceId("dev-4"), 6000, R2),
  ];

  it("is independent of the order the ops are given in", async () => {
    const expected = buildTrustedDevices(fixtureOps, G).knownSigners;
    await fc.assert(
      fc.property(fc.shuffledSubarray(fixtureOps, { minLength: fixtureOps.length }), (perm) => {
        expect(buildTrustedDevices(perm, G)).toEqual(buildTrustedDevices(fixtureOps, G));
        expect(buildTrustedDevices(perm, G).knownSigners).toEqual(expected);
      }),
    );
  });

  it("is monotone: adding ops never removes a known signer", async () => {
    await fc.assert(
      fc.property(fc.shuffledSubarray(fixtureOps), fc.shuffledSubarray(fixtureOps), (subset, extra) => {
        const small = buildTrustedDevices(subset, G).knownSigners;
        const big = buildTrustedDevices([...new Map([...subset, ...extra].map((o) => [o.opId, o])).values()], G)
          .knownSigners;
        for (const key of small) expect(big).toContain(key);
      }),
    );
  });
});

/** A trust header as packages/protocol's test/golden/trust.json stores it. */
interface GoldenTrustHeader {
  readonly opId: string;
  readonly hlc: string;
  readonly deviceId: string;
  readonly trustType: "device-add" | "device-remove" | "key-epoch" | "recovery-rotate";
  readonly subjectKey?: string;
  readonly signerKey: string;
}

interface GoldenTrustVector {
  readonly name: string;
  readonly root: { readonly recoveryKey: string };
  readonly headers: readonly GoldenTrustHeader[];
  readonly expected: { recoveryKey: string; knownSigners: string[]; trusted: string[]; ignored: string[] };
}

/** The golden vectors carry headers; the core replays ops, so each header becomes the op the
 *  test builders make for its trust type, with the header's own id, hlc, author and signer. */
function opFromGoldenHeader(h: GoldenTrustHeader): Op {
  const opts = { opId: h.opId, at: h.hlc, device: h.deviceId, signer: h.signerKey };
  const subject = h.subjectKey ?? "";
  switch (h.trustType) {
    case "device-add":
      return deviceAdd(subject, opts);
    case "device-remove":
      return deviceRemove(subject, opts);
    case "recovery-rotate":
      return recoveryRotate(subject, opts);
    case "key-epoch":
      return keyEpoch([h.deviceId], opts);
  }
}

describe("golden trust.json (shared with the relay's replay in packages/protocol)", () => {
  const vectors = loadGolden("trust") as GoldenTrustVector[];

  it.each(vectors)("reaches the same state from the headers alone: $name", ({ root, headers, expected }) => {
    // Only the fields a replay reads; the hashes and signatures of a header say nothing about trust.
    expect(trustFromHeaders(headers as unknown as readonly OpHeader[], root.recoveryKey)).toEqual(expected);
  });

  it("loads the vectors", () => {
    expect(vectors.length).toBeGreaterThan(0);
  });

  it.each(vectors)("$name", ({ root, headers, expected }) => {
    expect(buildTrustedDevices(headers.map(opFromGoldenHeader), root.recoveryKey)).toEqual(expected);
  });
});
