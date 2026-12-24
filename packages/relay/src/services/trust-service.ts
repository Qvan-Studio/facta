/*
 * The relay's trusted-device list. It equals what every replica computes from the same ops with the
 * protocol's replayTrust, starting at the genesis recovery key. A header that sorts after every
 * stored one is applied as one step; a late one, with a lower order key, can change an earlier
 * outcome, so everything is replayed.
 */
import {
  applyTrustStep,
  compareOrderKey,
  replayAccess,
  type GroupGenesis,
  type OpHeader,
  type TrustAccess,
  type TrustState,
} from "@qvan-studio/facta-protocol";
import { RelayError } from "../errors.ts";
import type { SqliteDriver } from "../storage/driver.ts";
import { getGroup, setRecoveryKey, type GroupRow } from "../storage/repos/groups.ts";
import { listTrustHeaderJson } from "../storage/repos/headers.ts";
import { listTrustedKeys, replaceTrustedKeys } from "../storage/repos/trusted-keys.ts";
import { quotaExceeded, type Authority } from "./quota.ts";

export const MAX_TRUST_HEADERS_PER_GROUP = 5_000;
/** For the headers that may use the reserve, so a group at the limit can still revoke and recover. */
export const TRUST_HEADER_RESERVE = 100;

/** Who may act in the group now; undefined when there is no such group. */
export function loadSigners(db: SqliteDriver, group: string): Pick<TrustState, "trusted" | "recoveryKey"> | undefined {
  const row = getGroup(db, group);
  return row === undefined ? undefined : { recoveryKey: row.recoveryKey, trusted: listTrustedKeys(db, group) };
}

interface History {
  readonly headers: OpHeader[]; // every trust header of the group, stored or applied by this batch
  newest: OpHeader | undefined; // by order key
}

function loadHistory(db: SqliteDriver, group: string): History {
  const headers = listTrustHeaderJson(db, group)
    .map((json) => JSON.parse(json) as OpHeader)
    .sort(compareOrderKey);
  return { headers, newest: headers.at(-1) };
}

function assertRoom(history: History, header: OpHeader, reserved: boolean): void {
  const limit = MAX_TRUST_HEADERS_PER_GROUP + (reserved ? TRUST_HEADER_RESERVE : 0);
  if (history.headers.length >= limit) throw quotaExceeded("The group's trust header limit is reached", header.opId);
}

/** The state after `header`, or undefined when the replay ignores it. */
function nextAccess(row: GroupRow, access: TrustAccess, history: History, header: OpHeader): TrustAccess | undefined {
  if (history.newest === undefined || compareOrderKey(header, history.newest) > 0) return applyTrustStep(access, header);
  const genesis = JSON.parse(row.genesisJson) as GroupGenesis;
  const replayed = replayAccess({ recoveryKey: genesis.recoverySignKey }, [...history.headers, header]);
  return replayed.ignored.includes(header.opId) ? undefined : replayed;
}

/** One push batch's view of the group's trust. It lives inside the push transaction. */
export interface BatchTrust extends Authority {
  /** Call for each new trust header, before it is stored. `reserved`: it may go over the limit. */
  apply(header: OpHeader, reserved: boolean): void;
  /** Writes the list, once, if any trust header was applied. */
  save(): void;
}

export function openBatchTrust(db: SqliteDriver, group: string): BatchTrust {
  const row = getGroup(db, group);
  if (row === undefined) throw new Error("openBatchTrust: unknown group");
  let access: TrustAccess = { recoveryKey: row.recoveryKey, trusted: new Set(listTrustedKeys(db, group)) };
  let history: History | undefined; // loaded at the first trust header
  return {
    recoveryKey: () => access.recoveryKey,
    isTrusted: (key) => access.trusted.has(key),
    apply(header, reserved) {
      history ??= loadHistory(db, group);
      assertRoom(history, header, reserved);
      const next = nextAccess(row, access, history, header);
      if (next === undefined) {
        throw new RelayError("forbidden", "The signer of this trust op is not authorized", { opId: header.opId });
      }
      access = next;
      history.headers.push(header);
      if (history.newest === undefined || compareOrderKey(header, history.newest) > 0) history.newest = header;
    },
    save() {
      if (history === undefined) return;
      replaceTrustedKeys(db, group, [...access.trusted]);
      setRecoveryKey(db, group, access.recoveryKey);
    },
  };
}
