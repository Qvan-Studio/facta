/** Plain type aliases (no brands): they document intent and keep test code short. */

/** UUIDv7, lowercase canonical form: xxxxxxxx-xxxx-7xxx-[89ab]xxx-xxxxxxxxxxxx */
export type OpId = string;
/** A memory version id: the opId of the Remember or Revise op that created the version, so
 *  `Trim{version}` and `Forget.versions` map directly to the op whose content part is dropped. */
export type MemoryId = OpId;
/** base64url (no padding) of a 32-byte Ed25519 public key: 43 chars of [A-Za-z0-9_-]. A device's
 *  id is its signing public key. The recovery key uses the same encoding. */
export type DeviceId = string;
/** base64url (no padding) of 16 random bytes: 22 chars. Header only, never inside an Op. */
export type SyncGroupId = string;

const UUID_V7_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const MS_LIMIT = 2 ** 48;
const RANDOM_LENGTH = 10;

function hex(bytes: readonly number[]): string {
  return bytes.map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** RFC 9562 section 5.7 layout. Pure: time and randomness are arguments. */
export function newUuidV7(msSinceEpoch: number, random10: Uint8Array): OpId {
  if (!Number.isInteger(msSinceEpoch) || msSinceEpoch < 0 || msSinceEpoch >= MS_LIMIT) {
    throw new RangeError(`newUuidV7: ms out of range: ${msSinceEpoch}`);
  }
  if (random10.length !== RANDOM_LENGTH) {
    throw new RangeError(`newUuidV7: expected ${RANDOM_LENGTH} random bytes, got ${random10.length}`);
  }
  const r = (i: number): number => random10[i] ?? 0;
  const msHex = msSinceEpoch.toString(16).padStart(12, "0");
  const tail = [
    0x70 | (r(0) & 0x0f),
    r(1),
    0x80 | (r(2) & 0x3f),
    r(3),
    r(4),
    r(5),
    r(6),
    r(7),
    r(8),
    r(9),
  ];
  const rest = hex(tail);
  return `${msHex.slice(0, 8)}-${msHex.slice(8)}-${rest.slice(0, 4)}-${rest.slice(4, 8)}-${rest.slice(8)}`;
}

export function isUuidV7(value: string): boolean {
  return UUID_V7_PATTERN.test(value);
}
