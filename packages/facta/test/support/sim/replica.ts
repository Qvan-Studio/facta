import { decodeHlc, encodeHlc } from "../../../src/core/hlc.ts";
import { newUuidV7, type DeviceId, type MemoryId, type OpId } from "../../../src/core/op/ids.ts";
import { sortByOrderKey } from "../../../src/core/op/order.ts";
import { isGroupOp, isMemoryOp, type MemoryContent, type Op, type Structure } from "../../../src/core/op/types.ts";
import { ClockAheadError } from "../../../src/core/ports/clock.ts";
import { componentOf, isComponentOp, reduceComponent, reduceGroup } from "../../../src/core/reduce/index.ts";
import type { ComponentState, GroupState } from "../../../src/core/reduce/index.ts";
import { classifyIncoming, type HoldReason, type Incoming } from "../../../src/core/sync/hold.ts";
import type { FakeClock } from "../fake-clock.ts";

export interface PendingOp {
  readonly op: Op;
  readonly reason: HoldReason;
}

/**
 * A replica without a store: the op set, the pending queue and the reduced states. Apply has the
 * shape of the production write path (add the op, observe a remote HLC, recompute the component or
 * the group state). Internal maps are replaced on every change, never mutated.
 */
export class SimReplica {
  readonly name: string;
  readonly deviceId: DeviceId;
  readonly clock: FakeClock;
  private readonly recoveryKey: DeviceId;
  private appliedOps: ReadonlyMap<OpId, Op> = new Map();
  private pendingOps: ReadonlyMap<OpId, PendingOp> = new Map();
  private componentStates: ReadonlyMap<MemoryId, ComponentState> = new Map();
  private componentIdByOp: ReadonlyMap<OpId, MemoryId> = new Map();
  private groupState: GroupState;
  private outbox: readonly Op[] = [];

  constructor(args: {
    readonly name: string;
    readonly deviceId: DeviceId;
    readonly clock: FakeClock;
    readonly recoveryKey: DeviceId;
    readonly genesis: readonly Op[];
  }) {
    this.name = args.name;
    this.deviceId = args.deviceId;
    this.clock = args.clock;
    this.recoveryKey = args.recoveryKey;
    this.groupState = reduceGroup([], args.recoveryKey);
    for (const op of sortByOrderKey(args.genesis)) this.apply(op);
  }

  applied(): ReadonlyMap<OpId, Op> {
    return this.appliedOps;
  }

  pending(): ReadonlyMap<OpId, PendingOp> {
    return this.pendingOps;
  }

  components(): ReadonlyMap<MemoryId, ComponentState> {
    return this.componentStates;
  }

  group(): GroupState {
    return this.groupState;
  }

  /** Author from the local view and apply it locally (no observe). 'blocked' when the stored HLC is
   *  beyond the drift cap, in which case nothing is emitted. */
  author(structure: Structure, content: MemoryContent | null): Op | "blocked" {
    let hlc;
    try {
      hlc = this.clock.now();
    } catch (error) {
      if (error instanceof ClockAheadError) return "blocked";
      throw error;
    }
    const op: Op = {
      opId: newUuidV7(hlc.wallMs, this.clock.randomBytes(10)),
      hlc: encodeHlc(hlc),
      deviceId: this.deviceId,
      structure,
      content,
    };
    this.apply(op);
    this.outbox = [...this.outbox, op];
    return op;
  }

  /** Insert-or-ignore by opId (applied or pending), classify, apply or hold, then drain. */
  receive(op: Op): void {
    if (this.appliedOps.has(op.opId) || this.pendingOps.has(op.opId)) return;
    const incoming = this.classify(op);
    if (incoming.kind === "hold") {
      this.pendingOps = new Map(this.pendingOps).set(op.opId, { op, reason: incoming.reason });
      return;
    }
    this.apply(op);
    this.drain();
  }

  /** Re-classify the pending ops in key order, repeating until a pass applies nothing. Called after
   *  anything was applied and by the world when the clock moved. */
  drain(): void {
    for (let progressed = true; progressed; ) {
      progressed = false;
      const next = new Map(this.pendingOps);
      for (const op of sortByOrderKey([...this.pendingOps.values()].map((entry) => entry.op))) {
        const incoming = this.classify(op);
        if (incoming.kind === "hold") {
          next.set(op.opId, { op, reason: incoming.reason });
          continue;
        }
        next.delete(op.opId);
        this.apply(op);
        progressed = true;
      }
      this.pendingOps = next;
    }
  }

  takeOutbox(): readonly Op[] {
    const out = this.outbox;
    this.outbox = [];
    return out;
  }

  private classify(op: Op): Incoming {
    const signers = new Set(this.groupState.trust.knownSigners);
    return classifyIncoming({
      op,
      localWallMs: this.clock.wallMs(),
      isApplied: (id) => {
        const found = this.appliedOps.get(id);
        return found !== undefined && isMemoryOp(found);
      },
      isKnownSigner: (key) => signers.has(key),
    });
  }

  private apply(op: Op): void {
    if (op.deviceId !== this.deviceId) this.clock.observe(decodeHlc(op.hlc));
    this.appliedOps = new Map(this.appliedOps).set(op.opId, op);
    if (isComponentOp(op)) this.applyComponentOp(op);
    else this.groupState = reduceGroup([...this.appliedOps.values()].filter(isGroupOp), this.recoveryKey);
  }

  private applyComponentOp(op: Op): void {
    const component = componentOf(op, [...this.appliedOps.values()].filter(isComponentOp));
    const state = reduceComponent(component);
    const absorbed = new Set(component.flatMap((member) => this.componentIdByOp.get(member.opId) ?? []));
    const states = new Map([...this.componentStates].filter(([id]) => !absorbed.has(id)));
    this.componentStates = states.set(state.componentId, state);
    this.componentIdByOp = new Map([
      ...this.componentIdByOp,
      ...component.map((member): [OpId, MemoryId] => [member.opId, state.componentId]),
    ]);
  }
}
