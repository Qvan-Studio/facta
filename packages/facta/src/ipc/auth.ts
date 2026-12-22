import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

/*
 * Handshake proofs (docs: issue #20, "Socket protocol"). The key is the UTF-8 bytes of the token
 * string; the token itself never crosses the socket. Each side proves it holds the token, so a
 * process that squatted the pipe name cannot talk a client into sending requests.
 */

const SERVER_LABEL = "facta/ipc/server/v1";
const CLIENT_LABEL = "facta/ipc/client/v1";
const NONCE_BYTES = 32;
const PROOF_CHARS = 43;
const PROOF_PATTERN = /^[A-Za-z0-9_-]+$/;

function proof(token: string, label: string, first: string, second: string): string {
  return createHmac("sha256", Buffer.from(token, "utf8")).update(`${label}\n${first}\n${second}`).digest("base64url");
}

export function newNonce(): string {
  return randomBytes(NONCE_BYTES).toString("base64url");
}

export function serverProof(token: string, clientNonce: string, serverNonce: string): string {
  return proof(token, SERVER_LABEL, clientNonce, serverNonce);
}

export function clientProof(token: string, clientNonce: string, serverNonce: string): string {
  return proof(token, CLIENT_LABEL, serverNonce, clientNonce);
}

/** Constant-time comparison; false (never a throw) for a malformed or differently sized proof. */
export function proofsMatch(expected: string, given: string): boolean {
  if (given.length !== PROOF_CHARS || !PROOF_PATTERN.test(given)) return false;
  const a = Buffer.from(expected, "base64url");
  const b = Buffer.from(given, "base64url");
  return a.length === b.length && timingSafeEqual(a, b);
}
