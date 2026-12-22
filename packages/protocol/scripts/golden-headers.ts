import { sha256 } from "@noble/hashes/sha2.js";
import { canonicalBytes } from "../src/canonical.ts";
import { b64uEncode, toHex, utf8 } from "../src/encoding.ts";
import { goldenKeys, signWith, type KeyName } from "./golden-keys.ts";

/* headers.json and invalid-headers.json. Every id, hash and timestamp here is made up. */

const keys = goldenKeys();
const pub = (name: KeyName): string => keys[name].publicKey;

const WALL_MS = 1_767_225_600_000; // 2026-01-01T00:00:00Z
export const SYNC_GROUP_ID = b64uEncode(new Uint8Array(16).fill(0x07));

export const hlcOf = (wallMs: number, counter = 0): string =>
  `${wallMs.toString(36).padStart(9, "0")}-${counter.toString(36).padStart(4, "0")}`;
export const opIdOf = (n: number): string => `01900000-0000-7000-8000-${n.toString(16).padStart(12, "0")}`;
export const hashOf = (label: string): string => b64uEncode(sha256(utf8(label)));

type Unsigned = Record<string, string | number>;

interface HeaderSpec {
  readonly name: string;
  readonly signer: KeyName;
  readonly author: KeyName;
  readonly n: number;
  readonly trust?: { trustType: string; subject?: KeyName };
}

function unsignedFor(spec: HeaderSpec): Unsigned {
  const base: Unsigned = {
    v: 1,
    opId: opIdOf(spec.n),
    hlc: hlcOf(WALL_MS + spec.n * 1000, spec.n),
    deviceId: pub(spec.author),
    syncGroupId: SYNC_GROUP_ID,
    structureHash: hashOf(`structure-${spec.n}`),
    contentHash: hashOf(`content-${spec.n}`),
  };
  if (spec.trust === undefined) return base;
  return {
    ...base,
    trustType: spec.trust.trustType,
    ...(spec.trust.subject === undefined ? {} : { subjectKey: pub(spec.trust.subject) }),
    signerKey: pub(spec.signer),
  };
}

const SPECS: readonly HeaderSpec[] = [
  { name: "plain-op", signer: "deviceA", author: "deviceA", n: 1 },
  { name: "first-device-add-signed-by-recovery", signer: "recovery", author: "deviceA", n: 2, trust: { trustType: "device-add", subject: "deviceA" } },
  { name: "device-add-signed-by-another-device", signer: "deviceA", author: "deviceA", n: 3, trust: { trustType: "device-add", subject: "deviceB" } },
  { name: "device-remove", signer: "deviceA", author: "deviceA", n: 4, trust: { trustType: "device-remove", subject: "deviceB" } },
  { name: "key-epoch", signer: "deviceA", author: "deviceA", n: 5, trust: { trustType: "key-epoch" } },
  { name: "recovery-rotate", signer: "recovery", author: "deviceA", n: 6, trust: { trustType: "recovery-rotate", subject: "recovery2" } },
  { name: "device-reset-add-by-old-device", signer: "deviceA", author: "deviceC", n: 7, trust: { trustType: "device-add", subject: "deviceC" } },
];

export function goldenHeaders(): readonly Record<string, unknown>[] {
  return SPECS.map((spec) => {
    const unsigned = unsignedFor(spec);
    const input = canonicalBytes(unsigned);
    const signature = signWith(spec.signer, input);
    return { name: spec.name, signer: spec.signer, unsigned, signingInputHex: toHex(input), header: { ...unsigned, signature } };
  });
}

const FAKE_SIG = b64uEncode(new Uint8Array(64).fill(0x2a));

interface Invalid {
  readonly name: string;
  readonly reason: string;
  readonly header: Record<string, unknown>;
}

function dropKey(obj: Record<string, unknown>, key: string): Record<string, unknown> {
  return Object.fromEntries(Object.entries(obj).filter(([k]) => k !== key));
}

export function goldenInvalidHeaders(): readonly Invalid[] {
  const [plainEntry, , addEntry, , epochEntry] = goldenHeaders();
  const plain = plainEntry?.header as Record<string, unknown>;
  const add = addEntry?.header as Record<string, unknown>;
  const epoch = epochEntry?.header as Record<string, unknown>;
  const str = (obj: Record<string, unknown>, key: string): string => String(obj[key]);
  return [
    { name: "unknown-key", reason: "strict object: unknown key", header: { ...plain, extra: 1 } },
    { name: "wrong-version", reason: "v must be 1", header: { ...plain, v: 2 } },
    { name: "padded-device-id", reason: "base64url must not be padded", header: { ...plain, deviceId: `${str(plain, "deviceId").slice(0, 42)}=` } },
    { name: "padded-signature", reason: "base64url must not be padded", header: { ...plain, signature: `${str(plain, "signature").slice(0, 85)}=` } },
    { name: "standard-alphabet-hash", reason: "base64url alphabet only", header: { ...plain, structureHash: `${str(plain, "structureHash").slice(0, 42)}+` } },
    { name: "nonzero-trailing-bits", reason: "non-zero trailing bits in base64url", header: { ...plain, contentHash: `${str(plain, "contentHash").slice(0, 42)}B` } },
    { name: "short-device-id", reason: "deviceId must be 43 characters", header: { ...plain, deviceId: str(plain, "deviceId").slice(0, 42) } },
    { name: "long-sync-group-id", reason: "syncGroupId must be 22 characters", header: { ...plain, syncGroupId: `${SYNC_GROUP_ID}A` } },
    { name: "short-signature", reason: "signature must be 86 characters", header: { ...plain, signature: FAKE_SIG.slice(0, 85) } },
    { name: "subject-key-on-plain-op", reason: "trust fields only on trust ops", header: { ...plain, subjectKey: pub("deviceB") } },
    { name: "signer-key-on-plain-op", reason: "trust fields only on trust ops", header: { ...plain, signerKey: pub("deviceA") } },
    { name: "trust-type-without-signer-key", reason: "signerKey required on a trust op", header: dropKey(add, "signerKey") },
    { name: "device-add-without-subject-key", reason: "subjectKey required on device-add", header: dropKey(add, "subjectKey") },
    { name: "key-epoch-with-subject-key", reason: "key-epoch has no subjectKey", header: { ...epoch, subjectKey: pub("deviceB") } },
    { name: "unknown-trust-type", reason: "trustType must be a known type", header: { ...add, trustType: "device-ban" } },
    { name: "uppercase-uuid", reason: "opId must be lowercase", header: { ...plain, opId: "01900000-0000-7ABC-8DEF-00000000000A" } },
    { name: "uuid-version-6", reason: "opId must be UUID version 7", header: { ...plain, opId: "01900000-0000-6000-8000-000000000001" } },
    { name: "uuid-bad-variant", reason: "opId variant must be 8, 9, a or b", header: { ...plain, opId: "01900000-0000-7000-c000-000000000001" } },
    { name: "hlc-uppercase", reason: "hlc is lowercase base36", header: { ...plain, hlc: str(plain, "hlc").toUpperCase() } },
    { name: "hlc-wrong-width", reason: "hlc is 9 + 4 characters", header: { ...plain, hlc: "abc-0001" } },
    { name: "hlc-no-separator", reason: "hlc needs the dash", header: { ...plain, hlc: str(plain, "hlc").replace("-", "_") } },
  ];
}
