import { describe, expect, it } from "vitest";
import { MAX_DRIFT_MS, compareHlc, decodeHlc } from "../../src/core/hlc.ts";
import type { MemoryContent, Op } from "../../src/core/op/types.ts";
import { fcParams } from "../support/fc.ts";
import { DEVICE, INTRUDER_OPS, LATE_DEVICE_OPS } from "../support/sim/fixtures.ts";
import { SimRelay } from "../support/sim/relay.ts";
import { SimRng } from "../support/sim/rng.ts";
import { toView } from "../support/sim/view.ts";
import { createReplicas, runWorld } from "../support/sim/world.ts";

const CONTENT: MemoryContent = { text: "use tabs", scope: "global", kind: "fact", tags: [] };

function authored(op: Op | "blocked"): Op {
  if (op === "blocked") throw new Error("expected an op, the author was blocked");
  return op;
}

const [A, B, C] = [0, 1, 2] as const;

function remember(replica: ReturnType<typeof createReplicas>[number]): Op {
  return authored(
    replica.author({ type: "remember/v1", createdAt: replica.clock.wallMs(), source: "agent" }, CONTENT),
  );
}

describe("SimReplica", () => {
  it("holds a Revise that arrives before its Remember, then applies both", () => {
    const replicas = createReplicas(0, 1);
    const root = remember(replicas[B]);
    const revision = authored(
      replicas[B].author({ type: "revise/v1", prev: root.opId, createdAt: 0, source: "agent" }, CONTENT),
    );
    replicas[A].receive(revision);
    expect(replicas[A].applied().has(revision.opId)).toBe(false);
    expect(replicas[A].pending().get(revision.opId)?.reason).toEqual({
      kind: "missing-dependency",
      targetIds: [root.opId],
    });
    replicas[A].receive(root);
    expect(replicas[A].pending().size).toBe(0);
    expect(replicas[A].applied().has(revision.opId)).toBe(true);
    expect(toView(replicas[A])).toStrictEqual(toView(replicas[B]));
  });

  it("ignores a duplicate delivery", () => {
    const replicas = createReplicas(0, 1);
    const op = remember(replicas[B]);
    replicas[A].receive(op);
    const once = toView(replicas[A]);
    const appliedSize = replicas[A].applied().size;
    replicas[A].receive(op);
    expect(replicas[A].applied().size).toBe(appliedSize);
    expect(toView(replicas[A])).toStrictEqual(once);
  });

  it("holds a skewed op without moving the receiver's clock, and applies it after the clock catches up", () => {
    const replicas = createReplicas(10 * 60 * 1000, 1);
    const skewed = remember(replicas[C]);
    const lastBefore = replicas[A].clock.last();
    replicas[A].receive(skewed);
    expect(replicas[A].pending().get(skewed.opId)?.reason.kind).toBe("clock-ahead");
    expect(replicas[A].clock.last()).toEqual(lastBefore);
    expect(compareHlc(replicas[A].clock.last(), decodeHlc(skewed.hlc))).toBe(-1);

    replicas[A].clock.advance(6 * 60 * 1000);
    replicas[A].drain();
    expect(replicas[A].pending().size).toBe(0);
    expect(replicas[A].applied().has(skewed.opId)).toBe(true);
    expect(compareHlc(replicas[A].clock.last(), decodeHlc(skewed.hlc))).toBe(1);
  });

  it("does not hold an op exactly at the drift cap", () => {
    const replicas = createReplicas(MAX_DRIFT_MS, 1);
    const op = remember(replicas[C]);
    replicas[A].receive(op);
    expect(replicas[A].applied().has(op.opId)).toBe(true);
  });

  it("keeps an intruder's ops pending as unknown-signer", () => {
    const replica = createReplicas(0, 1)[A];
    for (const op of INTRUDER_OPS) replica.receive(op);
    replica.drain();
    expect([...replica.pending().values()].map((p) => p.reason.kind)).toEqual(["unknown-signer", "unknown-signer"]);
    expect(INTRUDER_OPS.every((op) => !replica.applied().has(op.opId))).toBe(true);
  });

  it("releases a late device's ops when DeviceAdd{L} arrives", () => {
    const replicas = createReplicas(0, 1);
    for (const op of [...LATE_DEVICE_OPS].reverse()) replicas[B].receive(op);
    expect(replicas[B].pending().size).toBe(LATE_DEVICE_OPS.length);
    const add = authored(
      replicas[A].author({ type: "device-add/v1", key: DEVICE.L, kemPublicKey: "kem-key", name: "laptop" }, null),
    );
    replicas[B].receive(add);
    expect(replicas[B].pending().size).toBe(0);
    expect(LATE_DEVICE_OPS.every((op) => replicas[B].applied().has(op.opId))).toBe(true);
    expect(replicas[B].group().trust.trusted).toContain(DEVICE.L);
  });

  it("is blocked from authoring while its stored HLC exceeds the drift cap", () => {
    const replicas = createReplicas(10 * 60 * 1000, 1);
    remember(replicas[C]);
    replicas[C].clock.setWallMs(replicas[A].clock.wallMs());
    expect(replicas[C].author({ type: "remember/v1", createdAt: 0, source: "agent" }, CONTENT)).toBe("blocked");
    expect(replicas[C].takeOutbox()).toHaveLength(1);
  });

  it("returns the outbox once", () => {
    const replica = createReplicas(0, 1)[A];
    const op = remember(replica);
    expect(replica.takeOutbox()).toEqual([op]);
    expect(replica.takeOutbox()).toEqual([]);
  });
});

describe("SimRelay", () => {
  const ops = (n: number): Op[] => {
    const replica = createReplicas(0, 1)[A];
    return Array.from({ length: n }, () => remember(replica));
  };

  it("ignores a pushed op it already holds", () => {
    const relay = new SimRelay();
    const [op] = ops(1);
    relay.push([op!]);
    relay.push([op!]);
    expect(relay.all()).toHaveLength(1);
  });

  it("delivers a fraction of the undelivered ops, then the rest, each exactly once without duplicates", () => {
    const relay = new SimRelay();
    const pushed = ops(10);
    relay.push(pushed);
    const rng = new SimRng(7);
    const first = relay.deliver("A", rng, { fraction: 0.5, dupRate: 0 });
    expect(first).toHaveLength(5);
    const second = relay.deliver("A", rng, { fraction: 1, dupRate: 0 });
    expect(second).toHaveLength(5);
    expect(new Set([...first, ...second].map((op) => op.opId)).size).toBe(10);
    expect(relay.deliver("A", rng, { fraction: 1, dupRate: 0 })).toEqual([]);
  });

  it("re-delivers already delivered ops when dupRate is 1, and tracks replicas separately", () => {
    const relay = new SimRelay();
    relay.push(ops(4));
    const rng = new SimRng(3);
    relay.deliver("A", rng, { fraction: 1, dupRate: 0 });
    expect(relay.deliver("A", rng, { fraction: 1, dupRate: 1 })).toHaveLength(4);
    expect(relay.deliver("B", rng, { fraction: 1, dupRate: 1 })).toHaveLength(4);
  });

  it("shuffles deterministically from the seed", () => {
    const relay = new SimRelay();
    relay.push(ops(8));
    const a = relay.deliver("A", new SimRng(5), { fraction: 1, dupRate: 0 }).map((op) => op.opId);
    const other = new SimRelay();
    other.push(relay.all());
    const b = other.deliver("A", new SimRng(5), { fraction: 1, dupRate: 0 }).map((op) => op.opId);
    expect(a).toEqual(b);
  });
});

describe("runWorld", () => {
  const config = { cSkewMs: 0, seed: 1, injected: [], reservedIds: new Set<string>() };

  it("with no commands still adds L, applies every injected op and leaves only the intruder pending", () => {
    const result = runWorld(config, []);
    const [a, b, c] = result.views;
    expect(b).toStrictEqual(a);
    expect(c).toStrictEqual(a);
    expect(a.pending.map((p) => p.opId).sort()).toEqual([...result.intruderOps].sort());
    expect(result.appliedUnion.some((op) => op.deviceId === DEVICE.L)).toBe(true);
  });

  it("names the command index when an invariant fails", () => {
    expect(() => runWorld(config, [{ kind: "tick", ms: 1 }, { kind: "push", replica: 7 as 0 }])).toThrow(/command 1/);
  });
});

describe("fcParams", () => {
  it("picks 100 runs by default, 1000 for the property profile, and lets FC_NUM_RUNS win", () => {
    expect(fcParams({}).numRuns).toBe(100);
    expect(fcParams({ FC_PROFILE: "property" }).numRuns).toBe(1000);
    expect(fcParams({ FC_PROFILE: "property", FC_NUM_RUNS: "5000" }).numRuns).toBe(5000);
    expect(() => fcParams({ FC_NUM_RUNS: "abc" })).toThrow(/FC_NUM_RUNS/);
  });

  it("adds seed and path only when set", () => {
    expect(Object.keys(fcParams({})).sort()).toEqual(["numRuns", "verbose"]);
    expect(fcParams({ FC_SEED: "42", FC_PATH: "1:0" })).toMatchObject({ seed: 42, path: "1:0" });
  });
});
