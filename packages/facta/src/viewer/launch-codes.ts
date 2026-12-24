/*
 * The single-use codes `facta viewer` puts in the URL fragment. Only their SHA-256 hashes are
 * held, in memory: a restart voids them.
 */

export const LAUNCH_CODE_TTL_MS = 60_000;
export const MAX_OUTSTANDING_CODES = 16;
const CODE_BYTES = 32;

export interface LaunchCodes {
  issue(now: number): { code: string; expiresAt: number };
  /** True once for a code that has not expired; any lookup hit deletes the entry. */
  redeem(code: string, now: number): boolean;
}

export function createLaunchCodes(
  randomBytes: (n: number) => Uint8Array,
  sha256: (b: Uint8Array) => Uint8Array,
): LaunchCodes {
  /** Hash of the code to its expiry; insertion order is issue order. */
  const expiries = new Map<string, number>();
  const hashOf = (code: string): string => Buffer.from(sha256(Buffer.from(code))).toString("base64url");

  return {
    issue(now) {
      const code = Buffer.from(randomBytes(CODE_BYTES)).toString("base64url");
      const expiresAt = now + LAUNCH_CODE_TTL_MS;
      expiries.set(hashOf(code), expiresAt);
      const oldest = expiries.keys().next().value;
      if (expiries.size > MAX_OUTSTANDING_CODES && oldest !== undefined) expiries.delete(oldest);
      return { code, expiresAt };
    },
    redeem(code, now) {
      const hash = hashOf(code);
      const expiresAt = expiries.get(hash);
      expiries.delete(hash);
      return expiresAt !== undefined && now < expiresAt;
    },
  };
}
