import { MAX_DRIFT_MS, compareHlc, decodeHlc, hlcExceedsDriftCap, type Hlc } from "../../../src/core/hlc.ts";
import type { MemoryId, OpId } from "../../../src/core/op/ids.ts";
import { sortByOrderKey } from "../../../src/core/op/order.ts";
import type { Op } from "../../../src/core/op/types.ts";
import { FakeClock } from "../fake-clock.ts";
import type { SimCommand } from "./commands.ts";
import { DEVICE, FIXED_INJECTED, GENESIS_OPS, GENESIS_RECOVERY_KEY, INTRUDER_OPS, START_WALL_MS } from "./fixtures.ts";
import { noiseStructure } from "./noise.ts";
import { SimRelay } from "./relay.ts";
import { SimReplica } from "./replica.ts";
import { SimRng } from "./rng.ts";
import { toView, type ReplicaView } from "./view.ts";

export interface WorldConfig {
  readonly cSkewMs: number; // 0 or 360_000..1_200_000
  readonly seed: number;
  /** Extra ops released by `inject` in this order, after the fixed intruder / L / every-type ops. */
  readonly injected: readonly Op[];
  /** Ids noise must never pick (every memory created by a scenario). */
  readonly reservedIds: ReadonlySet<MemoryId>;
}

export interface WorldResult {
  readonly views: readonly [ReplicaView, ReplicaView, ReplicaView];
  readonly appliedUnion: readonly Op[];
  readonly intruderOps: ReadonlySet<OpId>;
}

type Replicas = readonly [SimReplica, SimReplica, SimReplica];

const FINAL_TICK_MS = 30 * 60 * 1000;
const FINAL_ROUNDS = 3;

/** A, B and C at the world's start. C's wall clock is `cSkewMs` ahead. */
export function createReplicas(cSkewMs: number, seed: number): Replicas {
  const make = (name: "A" | "B" | "C", offsetMs: number, i: number): SimReplica =>
    new SimReplica({
      name,
      deviceId: DEVICE[name],
      clock: new FakeClock(START_WALL_MS + offsetMs, seed + 1 + i * 7919),
      recoveryKey: GENESIS_RECOVERY_KEY,
      genesis: GENESIS_OPS,
    });
  return [make("A", 0, 0), make("B", 0, 1), make("C", cSkewMs, 2)];
}

class SimWorld {
  readonly replicas: Replicas;
  private readonly relay = new SimRelay();
  private readonly queue: readonly Op[];
  private released = 0;
  private elapsedMs = 0;
  private hasCorrectedClock = false;
  /** C's HLC when its clock was corrected: everything at or below it came from C's skewed writes. */
  private cLastAtCorrection: Hlc | null = null;

  private readonly config: WorldConfig;

  constructor(config: WorldConfig) {
    this.config = config;
    this.replicas = createReplicas(config.cSkewMs, config.seed);
    this.queue = [...FIXED_INJECTED, ...config.injected];
  }

  execute(command: SimCommand): void {
    switch (command.kind) {
      case "author":
        return this.author(command);
      case "push":
        return this.relay.push(this.replicas[command.replica].takeOutbox());
      case "pull": {
        const replica = this.replicas[command.replica];
        const rng = new SimRng(command.seed);
        return this.receiveAll(replica, this.relay.deliver(replica.name, rng, command));
      }
      case "tick":
        return this.tick(command.ms);
      case "inject":
        return this.release(command.count);
      case "correct-clock":
        return this.correctClock();
    }
  }

  /** Release the rest, advance 30 minutes, then full push/pull rounds with a drain on every replica. */
  finish(): void {
    this.ensureLateDeviceAdded();
    this.release(this.queue.length);
    this.tick(FINAL_TICK_MS);
    for (let round = 0; round < FINAL_ROUNDS; round++) {
      for (const replica of this.replicas) this.relay.push(replica.takeOutbox());
      this.replicas.forEach((replica, i) => {
        const rng = new SimRng(this.config.seed + round * 31 + i);
        this.receiveAll(replica, this.relay.deliverAll(replica.name, rng));
        replica.drain();
      });
    }
  }

  result(): WorldResult {
    const union = new Map<OpId, Op>();
    for (const replica of this.replicas) for (const [id, op] of replica.applied()) union.set(id, op);
    const [a, b, c] = this.replicas;
    return {
      views: [toView(a), toView(b), toView(c)],
      appliedUnion: sortByOrderKey([...union.values()]),
      intruderOps: new Set(INTRUDER_OPS.map((op) => op.opId)),
    };
  }

  /** Throws when a clock or authoring invariant is violated. */
  check(): void {
    for (const replica of this.replicas) {
      const last = replica.clock.last();
      // After correct-clock, C keeps the HLC its skewed clock issued, which can already be past an
      // op that turns clock-ahead against the corrected wall clock. That HLC came from C's own
      // writes, not from a held op: skip only held ops at or below it, and still catch any held op
      // that C's clock reached later. The drift check exempts C entirely after correction.
      const exempt = replica === this.replicas[2] && this.hasCorrectedClock;
      const floor = replica === this.replicas[2] ? this.cLastAtCorrection : null;
      for (const { op, reason } of replica.pending().values()) {
        const opHlc = decodeHlc(op.hlc);
        const explained = floor !== null && compareHlc(opHlc, floor) <= 0;
        if (!explained && reason.kind === "clock-ahead" && compareHlc(last, opHlc) >= 0) {
          throw new Error(`${replica.name}'s clock reached held op ${op.opId}: held ops must not move the clock`);
        }
      }
      if (!exempt && last.wallMs > replica.clock.wallMs() + MAX_DRIFT_MS) {
        throw new Error(`${replica.name}'s stored HLC is more than ${MAX_DRIFT_MS} ms ahead of its wall clock`);
      }
    }
  }

  private author(command: Extract<SimCommand, { kind: "author" }>): void {
    const replica = this.replicas[command.replica];
    const planned = noiseStructure(replica, command.action, this.config.reservedIds);
    if (planned === null) return;
    const mustBlock = hlcExceedsDriftCap(replica.clock.last(), replica.clock.wallMs());
    const wallMs = replica.clock.wallMs();
    const result = replica.author(planned.structure, planned.content);
    if (result === "blocked") {
      if (!mustBlock) throw new Error(`${replica.name} was blocked although its HLC is within the drift cap`);
      return;
    }
    if (mustBlock) throw new Error(`${replica.name} authored ${result.opId} while its HLC exceeds the drift cap`);
    if (decodeHlc(result.hlc).wallMs > wallMs + MAX_DRIFT_MS) {
      throw new Error(`${replica.name} authored ${result.opId} more than ${MAX_DRIFT_MS} ms ahead of its wall clock`);
    }
  }

  private receiveAll(replica: SimReplica, ops: readonly Op[]): void {
    for (const op of ops) replica.receive(op);
  }

  private tick(ms: number): void {
    this.elapsedMs += ms;
    for (const replica of this.replicas) {
      replica.clock.advance(ms);
      replica.drain();
    }
  }

  private release(count: number): void {
    this.relay.push(this.queue.slice(this.released, this.released + count));
    this.released = Math.min(this.queue.length, this.released + count);
  }

  private correctClock(): void {
    this.hasCorrectedClock = true;
    const c = this.replicas[2];
    this.cLastAtCorrection = c.clock.last();
    c.clock.setWallMs(START_WALL_MS + this.elapsedMs);
    c.drain();
  }

  /** Without a DeviceAdd{L} the late device's ops would stay pending for the wrong reason. */
  private ensureLateDeviceAdded(): void {
    const a = this.replicas[0];
    const added = [...a.applied().values()].some(
      (op) => op.deviceId === DEVICE.A && op.structure.type === "device-add/v1" && op.structure.key === DEVICE.L,
    );
    if (added) return;
    const result = a.author(
      { type: "device-add/v1", key: DEVICE.L, kemPublicKey: "kem-public-key-for-tests", name: "laptop" },
      null,
    );
    if (result === "blocked") throw new Error("A could not author DeviceAdd{L}: its clock is beyond the drift cap");
  }
}

/** Run the commands, check the clock and authoring invariants after every one (the error names the
 *  command index), then run the final phase. */
export function runWorld(config: WorldConfig, commands: readonly SimCommand[]): WorldResult {
  const world = new SimWorld(config);
  commands.forEach((command, index) => {
    try {
      world.execute(command);
      world.check();
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(`command ${index} (${JSON.stringify(command)}): ${reason}`, { cause: error });
    }
  });
  world.finish();
  world.check();
  return world.result();
}
