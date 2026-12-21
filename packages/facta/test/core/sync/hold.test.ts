import { beforeEach, describe, expect, it } from "vitest";
import { MAX_DRIFT_MS } from "../../../src/core/hlc.ts";
import { classifyIncoming } from "../../../src/core/sync/hold.ts";
import type { Op } from "../../../src/core/op/types.ts";
import { pin, remember, resetOpBuilders, revise, supersede } from "../../support/ops.ts";
import { devA, devB } from "../../support/reduce.ts";

beforeEach(resetOpBuilders);

const NOW = 10_000_000;
const known = new Set([devA]);

function classify(op: Op, opts: { applied?: readonly string[]; signers?: ReadonlySet<string>; wallMs?: number } = {}) {
  const applied = new Set(opts.applied ?? []);
  const signers = opts.signers ?? known;
  return classifyIncoming({
    op,
    localWallMs: opts.wallMs ?? NOW,
    isApplied: (id) => applied.has(id),
    isKnownSigner: (key) => signers.has(key),
  });
}

describe("classifyIncoming", () => {
  it("applies an op from a known signer, on time, with no dependencies", () => {
    expect(classify(remember({}, { at: NOW, device: devA }))).toEqual({ kind: "apply" });
  });

  it("holds an op whose signer is unknown", () => {
    const op = remember({}, { at: NOW, device: devB });
    expect(classify(op)).toEqual({ kind: "hold", reason: { kind: "unknown-signer" } });
  });

  it("checks the signer key, not the author, when the op carries a signerKey", () => {
    const op = remember({}, { at: NOW, device: devB, signer: devA });
    expect(classify(op)).toEqual({ kind: "apply" });
    const op2 = remember({}, { at: NOW, device: devA, signer: devB });
    expect(classify(op2)).toEqual({ kind: "hold", reason: { kind: "unknown-signer" } });
  });

  it("holds an op more than the drift cap ahead of the local clock, with aheadMs", () => {
    const op = remember({}, { at: NOW + MAX_DRIFT_MS + 1, device: devA });
    expect(classify(op)).toEqual({ kind: "hold", reason: { kind: "clock-ahead", aheadMs: MAX_DRIFT_MS + 1 } });
  });

  it("does not hold an op exactly at the drift cap", () => {
    const op = remember({}, { at: NOW + MAX_DRIFT_MS, device: devA });
    expect(classify(op)).toEqual({ kind: "apply" });
  });

  it("holds an op with unapplied dependencies, listing the missing ids sorted", () => {
    const r1 = remember({}, { at: 1000, device: devA });
    const r2 = remember({}, { at: 2000, device: devA });
    const link = supersede(r2.opId, r1.opId, { at: NOW, device: devA });
    const expected = [r1.opId, r2.opId].sort();
    expect(classify(link)).toEqual({ kind: "hold", reason: { kind: "missing-dependency", targetIds: expected } });
    expect(classify(link, { applied: [r1.opId] })).toEqual({
      kind: "hold",
      reason: { kind: "missing-dependency", targetIds: [r2.opId] },
    });
    expect(classify(link, { applied: [r1.opId, r2.opId] })).toEqual({ kind: "apply" });
  });

  it("does not count the id a Revise creates as a dependency", () => {
    const r = remember({}, { at: 1000, device: devA });
    const rev = revise(r.opId, {}, { at: NOW, device: devA });
    expect(classify(rev)).toEqual({ kind: "hold", reason: { kind: "missing-dependency", targetIds: [r.opId] } });
    expect(classify(rev, { applied: [r.opId] })).toEqual({ kind: "apply" });
  });

  it("orders the reasons: unknown signer, then clock ahead, then missing dependency", () => {
    const r = remember({}, { at: 1000, device: devA });
    const p = pin(r.opId, true, { at: NOW + MAX_DRIFT_MS + 5, device: devB });
    expect(classify(p).kind).toBe("hold");
    expect(classify(p)).toMatchObject({ reason: { kind: "unknown-signer" } });
    expect(classify(p, { signers: new Set([devA, devB]) })).toMatchObject({ reason: { kind: "clock-ahead" } });
    expect(classify(p, { signers: new Set([devA, devB]), wallMs: NOW + 10 })).toMatchObject({
      reason: { kind: "missing-dependency" },
    });
  });
});
