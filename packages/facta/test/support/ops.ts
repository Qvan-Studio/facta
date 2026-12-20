import { decodeHlc, encodeHlc, type HlcString } from "../../src/core/hlc.ts";
import { newUuidV7, type DeviceId, type MemoryId, type OpId } from "../../src/core/op/ids.ts";
import type {
  DeviceAddStructure,
  DeviceRemoveStructure,
  ExpireStructure,
  ForgetStructure,
  GroupSettingStructure,
  HistoryRetention,
  KeyEpochStructure,
  MemoryContent,
  MemorySource,
  Op,
  PinStructure,
  RecoveryRotateStructure,
  RememberStructure,
  ReviseStructure,
  Structure,
  SupersedeStructure,
  TouchKind,
  TouchStructure,
  TrimStructure,
} from "../../src/core/op/types.ts";

const FIRST_AT = Date.UTC(2026, 0, 1);
const AT_STEP_MS = 1_000;
const DEFAULT_KEM_KEY = "kem-public-key-for-tests";

let nextAt = FIRST_AT;
let sequence = 0;

/** Call in `beforeEach` so default timestamps and ids restart for every test. */
export function resetOpBuilders(): void {
  nextAt = FIRST_AT;
  sequence = 0;
}

/** A DeviceId-shaped (43 chars of [A-Za-z0-9_-]) made-up id; `label` must be in that alphabet. */
export function testDeviceId(label: string): DeviceId {
  return (label + "A".repeat(43)).slice(0, 43);
}

export function hlcAt(wallMs: number, counter = 0): HlcString {
  return encodeHlc({ wallMs, counter });
}

export interface OpOptions {
  readonly at?: number | HlcString;
  readonly device?: DeviceId;
  readonly signer?: DeviceId;
  readonly opId?: OpId;
}
export type MemoryOpOptions = OpOptions & { source?: MemorySource; createdAt?: number };

const DEFAULT_CONTENT: MemoryContent = {
  text: "Use pnpm in this repo",
  scope: "repo:acme/widgets",
  kind: "convention",
  tags: [],
};

function resolveAt(at: OpOptions["at"]): HlcString {
  if (typeof at === "string") return at;
  if (typeof at === "number") return hlcAt(at);
  const wallMs = nextAt;
  nextAt += AT_STEP_MS;
  return hlcAt(wallMs);
}

/** A unique, deterministic UUIDv7: time from `wallMs`, "random" bytes from a call counter. */
function freshId(wallMs: number): OpId {
  sequence += 1;
  const bytes = new Uint8Array(10);
  new DataView(bytes.buffer).setUint32(6, sequence);
  return newUuidV7(wallMs, bytes);
}

function build<S extends Structure>(
  structure: (hlc: HlcString, wallMs: number) => S,
  opts: OpOptions,
  content: MemoryContent | null,
): Op<S> {
  const hlc = resolveAt(opts.at);
  const wallMs = decodeHlc(hlc).wallMs;
  return {
    opId: opts.opId ?? freshId(wallMs),
    hlc,
    deviceId: opts.device ?? testDeviceId("dev-a"),
    ...(opts.signer === undefined ? {} : { signerKey: opts.signer }),
    structure: structure(hlc, wallMs),
    content,
  };
}

function memoryContent(partial: Partial<MemoryContent>): MemoryContent {
  return { ...DEFAULT_CONTENT, ...partial };
}

export function remember(content: Partial<MemoryContent> = {}, opts: MemoryOpOptions = {}): Op<RememberStructure> {
  return build(
    (_hlc, wallMs): RememberStructure => ({
      type: "remember/v1",
      createdAt: opts.createdAt ?? wallMs,
      source: opts.source ?? "agent",
    }),
    opts,
    memoryContent(content),
  );
}

export function revise(
  prev: MemoryId,
  content: Partial<MemoryContent> = {},
  opts: MemoryOpOptions = {},
): Op<ReviseStructure> {
  return build(
    (_hlc, wallMs): ReviseStructure => ({
      type: "revise/v1",
      prev,
      createdAt: opts.createdAt ?? wallMs,
      source: opts.source ?? "agent",
    }),
    opts,
    memoryContent(content),
  );
}

export function supersede(old: MemoryId, next: MemoryId, opts: OpOptions = {}): Op<SupersedeStructure> {
  return build((): SupersedeStructure => ({ type: "supersede/v1", old, new: next }), opts, null);
}

export function forget(target: MemoryId, versions: readonly MemoryId[], opts: OpOptions = {}): Op<ForgetStructure> {
  return build((): ForgetStructure => ({ type: "forget/v1", target, versions: [...versions] }), opts, null);
}

export function pin(chain: MemoryId, value: boolean, opts: OpOptions = {}): Op<PinStructure> {
  return build((): PinStructure => ({ type: "pin/v1", chain, value }), opts, null);
}

export function touch(chain: MemoryId, kind: TouchKind, opts: OpOptions = {}): Op<TouchStructure> {
  return build((): TouchStructure => ({ type: "touch/v1", chain, kind }), opts, null);
}

export function expire(chain: MemoryId, cutoff: number, opts: OpOptions = {}): Op<ExpireStructure> {
  return build((): ExpireStructure => ({ type: "expire/v1", chain, cutoff }), opts, null);
}

export function groupSetting(value: HistoryRetention, opts: OpOptions = {}): Op<GroupSettingStructure> {
  return build((): GroupSettingStructure => ({ type: "group-setting/v1", key: "history", value }), opts, null);
}

export function trim(version: MemoryId, opts: OpOptions = {}): Op<TrimStructure> {
  return build((): TrimStructure => ({ type: "trim/v1", version }), opts, null);
}

export function deviceAdd(key: DeviceId, opts: OpOptions & { name?: string } = {}): Op<DeviceAddStructure> {
  return build(
    (): DeviceAddStructure => ({
      type: "device-add/v1",
      key,
      kemPublicKey: DEFAULT_KEM_KEY,
      name: opts.name ?? "laptop",
    }),
    opts,
    null,
  );
}

export function deviceRemove(key: DeviceId, opts: OpOptions = {}): Op<DeviceRemoveStructure> {
  return build((): DeviceRemoveStructure => ({ type: "device-remove/v1", key }), opts, null);
}

export function keyEpoch(recipients: readonly DeviceId[], opts: OpOptions = {}): Op<KeyEpochStructure> {
  return build(
    (_hlc, wallMs): KeyEpochStructure => ({
      type: "key-epoch/v1",
      epochId: freshId(wallMs),
      wrappedKeys: recipients.map((recipient, i) => ({ recipient, wrapped: `wrapped-key-${i}` })),
    }),
    opts,
    null,
  );
}

export function recoveryRotate(signPublicKey: DeviceId, opts: OpOptions = {}): Op<RecoveryRotateStructure> {
  return build(
    (): RecoveryRotateStructure => ({ type: "recovery-rotate/v1", signPublicKey, kemPublicKey: DEFAULT_KEM_KEY }),
    opts,
    null,
  );
}
