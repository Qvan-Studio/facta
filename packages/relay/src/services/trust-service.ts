/*
 * The relay's trusted-device list. Every accepted trust header recomputes it with the protocol's
 * replayTrust from the genesis recovery key, so it equals what every replica computes from the same
 * ops, even when a late header with a lower order key changes an earlier outcome.
 */
import { replayTrust, type GroupGenesis, type OpHeader, type TrustState } from "@qvan-studio/facta-protocol";
import { RelayError } from "../errors.ts";
import type { SqliteDriver } from "../storage/driver.ts";
import { getGroup, setRecoveryKey } from "../storage/repos/groups.ts";
import { listTrustHeaderJson } from "../storage/repos/headers.ts";
import { listTrustedKeys, replaceTrustedKeys } from "../storage/repos/trusted-keys.ts";

/** Who may act in the group now; undefined when there is no such group. */
export function loadSigners(db: SqliteDriver, group: string): Pick<TrustState, "trusted" | "recoveryKey"> | undefined {
  const row = getGroup(db, group);
  return row === undefined ? undefined : { recoveryKey: row.recoveryKey, trusted: listTrustedKeys(db, group) };
}

export const isTrustedDevice = (db: SqliteDriver, group: string, key: string): boolean =>
  listTrustedKeys(db, group).includes(key);

/** Call inside the push transaction, before the header is stored. */
export function applyTrustHeader(db: SqliteDriver, group: string, header: OpHeader): void {
  const row = getGroup(db, group);
  if (row === undefined) throw new Error("applyTrustHeader: unknown group");
  const genesis = JSON.parse(row.genesisJson) as GroupGenesis;
  const stored = listTrustHeaderJson(db, group).map((json) => JSON.parse(json) as OpHeader);
  const state = replayTrust({ recoveryKey: genesis.recoverySignKey }, [...stored, header]);
  if (state.ignored.includes(header.opId)) {
    throw new RelayError("forbidden", "The signer of this trust op is not authorized", { opId: header.opId });
  }
  replaceTrustedKeys(db, group, state.trusted);
  setRecoveryKey(db, group, state.recoveryKey);
}
