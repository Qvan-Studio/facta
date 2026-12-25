/* A device with only the recovery phrase finds its group: the phrase does not encode the id. */
import { MAX_RECOVERY_GROUPS } from "@qvan-studio/facta-protocol";
import type { SqliteDriver } from "../storage/driver.ts";
import { findByRecoveryKey } from "../storage/repos/groups.ts";

/** The groups that have `key` as their current recovery key; a rotated-out key finds none. */
export const groupsForRecoveryKey = (db: SqliteDriver, key: string): string[] =>
  findByRecoveryKey(db, key, MAX_RECOVERY_GROUPS);
