import { createSnapshotService, type Fetched, type SnapshotDeps, type SnapshotService } from "../snapshot/index.ts";
import { classify, type Run } from "./classify.ts";
import { commitOutcomes } from "./commit.ts";
import { openEnvelope } from "./fetch-and-open.ts";
import { createAdmission } from "./trust.ts";
import type { Outcome, SyncDeps } from "./types.ts";

/*
 * The snapshot service over a sync service's own parts: what a snapshot brings goes through the
 * same opening, hold rules and commit as a pulled page. No frontier is written.
 */

async function intake(deps: SyncDeps, batch: readonly Fetched[]): Promise<void> {
  const group = deps.crypto.group();
  if (group === null) return;
  const admission = createAdmission(await deps.store.ops.groupOps(), group.recovery.signPublicKey);
  const run: Run = { admission, created: new Set(), fetched: new Set() };
  const outcomes: Outcome[] = [];
  for (const item of batch) {
    if ("envelope" in item) {
      const opened = openEnvelope(deps, item.envelope);
      const gone = item.gone === true && opened.kind !== "reject";
      outcomes.push(await classify(deps, run, gone ? { ...opened, gone: true } : opened));
    } else {
      const reason = { kind: "awaiting-body", part: "content", attempts: 1, lastError: item.awaiting } as const;
      outcomes.push({ kind: "hold", header: item.header, reason, op: null, envelope: null });
    }
  }
  const previous = new Map((await deps.store.sync.pending()).map((entry) => [entry.opId, entry]));
  await commitOutcomes(deps, { outcomes, previous });
}

export function snapshotDeps(deps: SyncDeps): SnapshotDeps {
  return {
    store: deps.store,
    transport: deps.transport,
    crypto: deps.crypto,
    clock: deps.clock,
    localDeviceId: deps.localDeviceId,
    currentSyncGroupId: deps.currentSyncGroupId,
    intake: (batch) => intake(deps, batch),
    log: deps.log,
  };
}

export const createSyncSnapshots = (deps: SyncDeps): SnapshotService => createSnapshotService(snapshotDeps(deps));
