import type { HlcString } from "../hlc.ts";
import type { DeviceId, MemoryId, OpId } from "./ids.ts";

/*
 * The unsealed op the core reduces over. The type field is a string "<name>/v<major>": a new
 * field or meaning is a new major ("remember/v2") handled by a new schema branch, and old ops
 * keep their old type forever. These types are hand-written; a type-level test in
 * test/core/op/schemas.test.ts keeps them equal to the zod schemas in schemas.ts.
 */

/** `global`, or `repo:` and 2..20 path segments (`repo:acme/widgets`, `repo:acme/platform/widgets`). */
export type MemoryScope = "global" | `repo:${string}/${string}`;
export type MemoryKind = "fact" | "preference" | "convention" | "decision" | "gotcha";
/** manual: the user explicitly asked (CLI, viewer, MCP `remember` or `update` with userRequested: true).
 *  agent: the default for MCP `remember`. extracted: transcript extraction.
 *  Only `manual` makes a chain a keeper. */
export type MemorySource = "manual" | "agent" | "extracted";

export type OpType =
  | "remember/v1"
  | "revise/v1"
  | "supersede/v1"
  | "forget/v1"
  | "pin/v1"
  | "touch/v1"
  | "expire/v1"
  | "group-setting/v1"
  | "trim/v1"
  | "device-add/v1"
  | "device-remove/v1"
  | "key-epoch/v1"
  | "recovery-rotate/v1";

// ---- structure part: kept forever; everything reduceComponent / reduceGroup read ----
export interface RememberStructure {
  readonly type: "remember/v1";
  readonly createdAt: number; // epoch ms on the authoring device (original time on import)
  readonly source: MemorySource; // the design's "manual source flag"
}
export interface ReviseStructure {
  readonly type: "revise/v1";
  readonly prev: MemoryId; // version this one supersedes
  readonly createdAt: number;
  /** Merged on the author: 'manual' if either side is manual, else the newer side's source.
   *  Replay never recomputes it. */
  readonly source: MemorySource;
}
export interface SupersedeStructure {
  readonly type: "supersede/v1";
  readonly old: MemoryId;
  readonly new: MemoryId;
}
export interface ForgetStructure {
  readonly type: "forget/v1";
  readonly target: MemoryId;
  readonly versions: readonly MemoryId[]; // ids of target's chain the author held; 1..4096, unique
}
export interface PinStructure {
  readonly type: "pin/v1";
  readonly chain: MemoryId;
  readonly value: boolean;
}
export type TouchKind = "used" | "surfaced";
export interface TouchStructure {
  readonly type: "touch/v1";
  readonly chain: MemoryId;
  readonly kind: TouchKind;
}
export interface ExpireStructure {
  readonly type: "expire/v1";
  readonly chain: MemoryId;
  /** Epoch ms: now - 180 days at prune time. An op is "at or after the cutoff" when
   *  decodeHlc(op.hlc).wallMs >= cutoff. */
  readonly cutoff: number;
}
export type HistoryRetention = "trim" | "keep";
/** In force while no GroupSetting{history} exists: trimming is opt-in, history is the product. */
export const DEFAULT_HISTORY_RETENTION: HistoryRetention = "keep";
export interface GroupSettingStructure {
  readonly type: "group-setting/v1";
  readonly key: "history"; // discriminant; new keys arrive as group-setting/v2
  readonly value: HistoryRetention;
}
export interface TrimStructure {
  readonly type: "trim/v1";
  readonly version: MemoryId;
}
export interface DeviceAddStructure {
  readonly type: "device-add/v1";
  readonly key: DeviceId; // the new device's signing key (= its DeviceId)
  readonly kemPublicKey: string; // base64url X-Wing public key, so epochs can be wrapped to it
  readonly name: string; // 1..64 chars, shown in `facta status`
}
export interface DeviceRemoveStructure {
  readonly type: "device-remove/v1";
  readonly key: DeviceId;
}
export interface WrappedEpochKey {
  readonly recipient: DeviceId;
  readonly wrapped: string; // base64url
}
export interface KeyEpochStructure {
  readonly type: "key-epoch/v1";
  readonly epochId: OpId; // UUIDv7
  readonly wrappedKeys: readonly WrappedEpochKey[]; // 1..64; recipients unique
}
/** `facta recovery rotate`: the new recovery public keys become the group's root. */
export interface RecoveryRotateStructure {
  readonly type: "recovery-rotate/v1";
  readonly signPublicKey: DeviceId; // new recovery Ed25519 public key (DeviceId encoding)
  readonly kemPublicKey: string; // new recovery X-Wing public key, base64url
}

export type Structure =
  | RememberStructure
  | ReviseStructure
  | SupersedeStructure
  | ForgetStructure
  | PinStructure
  | TouchStructure
  | ExpireStructure
  | GroupSettingStructure
  | TrimStructure
  | DeviceAddStructure
  | DeviceRemoveStructure
  | KeyEpochStructure
  | RecoveryRotateStructure;

/** Ops that create a memory version and carry a MemoryContent. */
export type MemoryStructure = RememberStructure | ReviseStructure;
/** Ops that belong to no component (reduced by reduceGroup). */
export type GroupStructure =
  | GroupSettingStructure
  | DeviceAddStructure
  | DeviceRemoveStructure
  | KeyEpochStructure
  | RecoveryRotateStructure;

// ---- content part: droppable ----
/** Who wrote it, for blame. */
export interface MemoryOrigin {
  readonly agent?: string; // 1..64 chars, e.g. 'claude-code', 'codex'
  readonly sessionId?: string; // 1..128 chars
}
export interface MemoryContent {
  readonly text: string; // 1..4096 UTF-16 code units, already redacted
  readonly scope: MemoryScope;
  readonly kind: MemoryKind;
  readonly tags: readonly string[]; // 0..16, each /^[a-z0-9][a-z0-9-]{0,47}$/, unique, sorted
  readonly origin?: MemoryOrigin;
}

// ---- the unsealed op the core reduces over ----
export interface Op<S extends Structure = Structure> {
  readonly opId: OpId; // from the header once step 7 exists
  readonly hlc: HlcString; // from the header
  readonly deviceId: DeviceId; // the AUTHOR (order key uses it)
  /** The signer when it is not the author (header `signerKey`): only on trust ops, e.g. the
   *  first DeviceAdd is authored by the new device and signed by the recovery key. */
  readonly signerKey?: DeviceId;
  readonly structure: S;
  /** MemoryContent for Remember/Revise while the content part is held; null for every other
   *  type, and null once the content part was dropped (Forget, Trim, deleteBodies) or arrived
   *  "gone". Nothing that reduces ops may branch on content. */
  readonly content: MemoryContent | null;
}

export function opSigner(op: Op): DeviceId {
  return op.signerKey ?? op.deviceId;
}

/** Highest HLC seen per device. */
export type Frontier = Readonly<Record<DeviceId, HlcString>>;

export function isMemoryOp(op: Op): op is Op<MemoryStructure> {
  return op.structure.type === "remember/v1" || op.structure.type === "revise/v1";
}

export function isGroupOp(op: Op): op is Op<GroupStructure> {
  switch (op.structure.type) {
    case "group-setting/v1":
    case "device-add/v1":
    case "device-remove/v1":
    case "key-epoch/v1":
    case "recovery-rotate/v1":
      return true;
    default:
      return false;
  }
}
