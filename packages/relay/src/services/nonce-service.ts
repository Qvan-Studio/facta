/* Replay protection: a signed request is accepted once. */
import { REQUEST_WINDOW_MS } from "@qvan-studio/facta-protocol";
import type { SqliteDriver } from "../storage/driver.ts";
import { deleteExpiredNonces, insertNonce } from "../storage/repos/nonces.ts";

const MARGIN_MS = 1_000;

/** Records the nonce until its timestamp can no longer be accepted. False when it was used before. */
export function useNonce(db: SqliteDriver, signer: string, nonce: string, timestamp: number): boolean {
  return insertNonce(db, signer, nonce, timestamp + REQUEST_WINDOW_MS + MARGIN_MS);
}

export const purgeNonces = (db: SqliteDriver, nowMs: number): void => deleteExpiredNonces(db, nowMs);
