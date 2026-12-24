import type { SqliteDriver } from "../driver.ts";

/** False when this signer already used this nonce. */
export function insertNonce(db: SqliteDriver, signer: string, nonce: string, expiresAtMs: number): boolean {
  const sql = "INSERT INTO nonces (signer_key, nonce, expires_at_ms) VALUES (?, ?, ?) ON CONFLICT DO NOTHING";
  return db.run(sql, signer, nonce, expiresAtMs) === 1;
}

export function deleteExpiredNonces(db: SqliteDriver, nowMs: number): void {
  db.run("DELETE FROM nonces WHERE expires_at_ms < ?", nowMs);
}
