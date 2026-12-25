import type { Op } from "../../core/op/types.ts";
import type { Envelope } from "../../core/ports/index.ts";
import { sealingEpoch } from "../../core/trust/epochs.ts";
import { replayKeyEpochs } from "../key-epochs.ts";
import { sealWith } from "../sealed-trust-op.ts";
import type { SyncDeps } from "./types.ts";

/* One local op to its envelope, signed with the device key. */

/** Seals with the epoch each op may have where it is ordered (`sealingEpoch`), as the log is now. */
export async function sealer(deps: SyncDeps): Promise<(op: Op) => Envelope> {
  const replayed = await replayKeyEpochs(deps);
  const held = new Set(deps.crypto.epochIds());
  return (op) => {
    const current = deps.crypto.currentEpochId();
    const epochId =
      replayed === null || current === null
        ? undefined
        : sealingEpoch(replayed.views, deps.localDeviceId, op, current, (id) => held.has(id));
    return sealWith(deps.crypto, deps.currentSyncGroupId(), op, (unsigned) => deps.crypto.signHeader(unsigned), epochId);
  };
}
