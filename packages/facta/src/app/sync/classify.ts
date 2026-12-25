import { classifyIncoming } from "../../core/sync/hold.ts";
import { opDependencies } from "../../core/reduce/component.ts";
import { isMemoryOp } from "../../core/op/types.ts";
import type { Admission } from "./trust.ts";
import type { Opened, Outcome, SyncDeps } from "./types.ts";

/* #8's hold rules over an opened op, with what this run has accepted but not yet committed. */

export interface Run {
  readonly admission: Admission;
  /** Versions created by ops this run has accepted. */
  readonly created: Set<string>;
  /** Headers whose bodies this run has asked for: once per cycle, so a release does not ask again. */
  readonly fetched: Set<string>;
}

async function appliedAmong(deps: SyncDeps, run: Run, ids: readonly string[]): Promise<ReadonlySet<string>> {
  const found = await Promise.all(
    ids.map(async (id) => {
      if (run.created.has(id)) return id;
      const type = (await deps.store.ops.header(id))?.type;
      return type === "remember/v1" || type === "revise/v1" ? id : null;
    }),
  );
  return new Set(found.filter((id) => id !== null));
}

/** Records an accepted op in `run`, so later ones may depend on it. */
export async function classify(deps: SyncDeps, run: Run, opened: Opened): Promise<Outcome> {
  if (opened.kind !== "opened") return opened;
  const { header, op, envelope } = opened;
  const gone = opened.gone === true ? { gone: true as const } : {};
  const applied = await appliedAmong(deps, run, opDependencies(op));
  const incoming = classifyIncoming({
    op,
    localWallMs: deps.clock.wallMs(),
    isApplied: (id) => applied.has(id),
    isKnownSigner: (key) => run.admission.isKnown(key),
  });
  if (incoming.kind === "hold") return { kind: "hold", header, reason: incoming.reason, op, envelope, ...gone };
  run.admission.accept(op);
  if (isMemoryOp(op)) run.created.add(op.opId);
  return { kind: "apply", header, op, envelope, ...gone };
}
