import type { Op } from "../../core/op/types.ts";
import type { Envelope } from "../../core/ports/index.ts";
import { sealWith } from "../sealed-trust-op.ts";
import type { SyncDeps } from "./types.ts";

/* One local op to its envelope, signed with the device key. */

export const sealOp = (deps: SyncDeps, op: Op): Envelope =>
  sealWith(deps.crypto, deps.currentSyncGroupId(), op, (unsigned) => deps.crypto.signHeader(unsigned));
