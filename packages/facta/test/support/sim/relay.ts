import type { OpId } from "../../../src/core/op/ids.ts";
import type { Op } from "../../../src/core/op/types.ts";
import type { SimRng } from "./rng.ts";

export interface DeliverOptions {
  /** In (0, 1]: the share of the not-yet-delivered ops to deliver now (rounded up). */
  readonly fraction: number;
  /** Probability, per already-delivered op, of delivering it again. */
  readonly dupRate: number;
}

/**
 * The in-memory relay of the simulation: an append-only log of unsealed ops plus, per replica,
 * what it was already sent. It delivers in random order and re-delivers old ops. The sealed-blob
 * Transport port and its in-memory adapter belong to the sync client, not here.
 */
export class SimRelay {
  private readonly log: Op[] = [];
  private readonly known = new Set<OpId>();
  private readonly delivered = new Map<string, Set<OpId>>();

  /** Insert-or-ignore by opId. */
  push(ops: readonly Op[]): void {
    for (const op of ops) {
      if (this.known.has(op.opId)) continue;
      this.known.add(op.opId);
      this.log.push(op);
    }
  }

  deliver(replica: string, rng: SimRng, opts: DeliverOptions): Op[] {
    const seen = this.deliveredTo(replica);
    const fresh = this.log.filter((op) => !seen.has(op.opId));
    const count = Math.min(fresh.length, Math.ceil(fresh.length * opts.fraction));
    const picked = rng.shuffle(fresh).slice(0, count);
    const dups = this.log.filter((op) => seen.has(op.opId) && rng.chance(opts.dupRate));
    for (const op of picked) seen.add(op.opId);
    return rng.shuffle([...picked, ...dups]);
  }

  /** Everything not yet delivered to `replica`, shuffled, plus duplicates. */
  deliverAll(replica: string, rng: SimRng): Op[] {
    return this.deliver(replica, rng, { fraction: 1, dupRate: 0.2 });
  }

  all(): readonly Op[] {
    return [...this.log];
  }

  private deliveredTo(replica: string): Set<OpId> {
    const existing = this.delivered.get(replica);
    if (existing !== undefined) return existing;
    const created = new Set<OpId>();
    this.delivered.set(replica, created);
    return created;
  }
}
