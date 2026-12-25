import { decodeHlc } from "../core/hlc.ts";
import { trustFieldsFor } from "../core/op/header.ts";
import { parseOpParts } from "../core/op/schemas.ts";
import type { DeviceAddStructure, KeyEpochStructure, Op, Structure } from "../core/op/types.ts";
import type { Clock } from "../core/ports/clock.ts";
import { CryptoError, type Crypto, type RecoverySession, type SealedOp, type StagedIdentity } from "../core/ports/crypto.ts";
import type { Store } from "../core/ports/index.ts";
import { applyOpsInTx } from "./apply-ops.ts";
import { buildOp } from "./build-op.ts";

/*
 * The first device's bootstrap (docs/design.md, "Devices and keys"): recovery keys from a new
 * phrase, the first epoch key, a DeviceAdd signed by the recovery key and a KeyEpoch signed by
 * the device. The phrase is only returned to the caller; nothing here stores or logs it.
 */

export interface SyncIdentityDeps {
  readonly crypto: Crypto;
  readonly store: Store;
  readonly clock: Clock;
  readonly device: { readonly deviceId: string; readonly syncGroupId: string };
}

export interface SyncIdentityDraft {
  /** Shown once by the CLI, never logged. */
  readonly phrase: string;
  /** 1-based and distinct: the words the user is asked for. */
  readonly confirmPositions: readonly [number, number, number];
  commit(): Promise<{ deviceId: string; syncGroupId: string }>;
  discard(): void;
}

const PHRASE_WORDS = 24;
const UNBIASED_LIMIT = 256 - (256 % PHRASE_WORDS);

function pickPositions(clock: Clock): [number, number, number] {
  const picked = new Set<number>();
  while (picked.size < 3) {
    const [byte = 0] = clock.randomBytes(1);
    if (byte < UNBIASED_LIMIT) picked.add((byte % PHRASE_WORDS) + 1);
  }
  return [...picked].sort((a, b) => a - b) as [number, number, number];
}

const encodeBody = (value: unknown): Uint8Array => new TextEncoder().encode(JSON.stringify(value));
const decodeBody = (bytes: Uint8Array): unknown => JSON.parse(new TextDecoder().decode(bytes));

interface Built {
  readonly op: Op;
  readonly sealed: SealedOp;
}

interface Bootstrapping {
  readonly deps: SyncIdentityDeps;
  readonly staged: StagedIdentity;
}

/** Builds, seals and signs one trust op. `clear` is for KeyEpoch only; `signer` is the recovery key. */
function trustOp(run: Bootstrapping, structure: Structure, how: { clear?: boolean; signer?: RecoverySession }): Built {
  const { deps, staged } = run;
  const built = buildOp(deps, structure, null);
  const op: Op = how.signer === undefined ? built : { ...built, signerKey: how.signer.publicKeys.signPublicKey };
  const seal = (part: "structure" | "content", value: unknown): Uint8Array => {
    const input = { opId: op.opId, part, plaintext: encodeBody(value) };
    return how.clear === true ? staged.sealClear(input) : staged.seal(input);
  };
  const parts = { structure: seal("structure", structure), content: seal("content", null) };
  const unsigned = {
    v: 1 as const,
    opId: op.opId,
    hlc: op.hlc,
    deviceId: op.deviceId,
    syncGroupId: staged.group.syncGroupId,
    structureHash: deps.crypto.hash(parts.structure),
    contentHash: deps.crypto.hash(parts.content),
    ...trustFieldsFor(structure),
    signerKey: op.signerKey ?? op.deviceId,
  };
  return { op, sealed: { header: staged.signHeader(unsigned, how.signer), ...parts } };
}

function deviceAdd(run: Bootstrapping, session: RecoverySession, name: string): Built {
  const { deviceId, kemPublicKey } = run.staged.device;
  const structure: DeviceAddStructure = { type: "device-add/v1", key: deviceId, kemPublicKey, name };
  return trustOp(run, structure, { signer: session });
}

function keyEpoch(run: Bootstrapping): Built {
  const { staged } = run;
  const { device, group, epochId } = staged;
  const recipients = [
    { recipient: device.deviceId, kemPublicKey: device.kemPublicKey },
    { recipient: group.recovery.signPublicKey, kemPublicKey: group.recovery.kemPublicKey },
  ];
  const wrappedKeys = recipients.map(({ recipient, kemPublicKey }) => ({
    recipient,
    wrapped: staged.wrapKey(epochId, kemPublicKey),
  }));
  const structure: KeyEpochStructure = { type: "key-epoch/v1", epochId, wrappedKeys };
  return trustOp(run, structure, { clear: true });
}

const appendOps = (store: Store, ops: readonly Op[]): Promise<unknown> =>
  store.transact((tx) => applyOpsInTx(tx, ops));

/**
 * A clock that stamps the bootstrap ops just before the oldest op in the store. A relay takes a
 * device's headers in rising hlc order only, and the bootstrap ops reach it first: stamped "now",
 * everything written before sync was turned on could never be pushed (#32).
 */
async function bootstrapClock({ store, clock }: SyncIdentityDeps): Promise<Clock> {
  const [oldest] = (await store.ops.since({}, 1)).ops;
  if (oldest === undefined) return clock;
  const wallMs = decodeHlc(oldest.hlc).wallMs - 1;
  let counter = 0;
  return {
    now: () => ({ wallMs, counter: counter++ }),
    observe: (remote) => clock.observe(remote),
    last: () => clock.last(),
    wallMs: () => clock.wallMs(),
    randomBytes: (n) => clock.randomBytes(n),
  };
}

/** One key-file write, then the Store. A failed Store write is repaired from the key file. */
async function bootstrap(deps: SyncIdentityDeps, phrase: string, deviceName: string): Promise<void> {
  const stamp = await bootstrapClock(deps);
  const session = deps.crypto.recovery.open(phrase);
  let staged: StagedIdentity | undefined;
  try {
    staged = deps.crypto.beginIdentity({ recovery: session.publicKeys });
    const run = { deps: { ...deps, clock: stamp }, staged };
    const genesis = staged.signGenesis(
      {
        type: "facta-group-genesis",
        syncGroupId: deps.device.syncGroupId,
        recoverySignKey: session.publicKeys.signPublicKey,
        createdAtMs: deps.clock.wallMs(),
      },
      session,
    );
    const built = [deviceAdd(run, session, deviceName), keyEpoch(run)];
    await staged.commit({ genesis, ops: built.map((b) => b.sealed) });
    await appendOps(deps.store, built.map((b) => b.op));
  } finally {
    staged?.discard();
    session.dispose();
  }
}

/** Throws `CryptoError("group-exists")` when this device already has recovery keys. */
export function draftSyncIdentity(deps: SyncIdentityDeps, input: { deviceName: string }): SyncIdentityDraft {
  if (deps.crypto.group() !== null) throw new CryptoError("group-exists", "sync keys already exist on this device");
  const phrase = deps.crypto.recovery.generatePhrase();
  let discarded = false;
  return {
    phrase,
    confirmPositions: pickPositions(deps.clock),
    async commit() {
      if (discarded) throw new Error("the draft was discarded");
      await bootstrap(deps, phrase, input.deviceName);
      return { deviceId: deps.device.deviceId, syncGroupId: deps.device.syncGroupId };
    },
    discard: () => {
      discarded = true;
    },
  };
}

/** The Op behind a sealed bootstrap envelope from this device's own key file. */
function openOp(crypto: Crypto, { header, structure, content }: SealedOp): Op {
  const allowClear = header.trustType === "key-epoch";
  const read = (part: "structure" | "content", blob: Uint8Array): unknown =>
    decodeBody(crypto.open({ opId: header.opId, part, blob, allowClear }));
  const { opId, hlc, deviceId, signerKey } = header;
  const signer = signerKey === undefined || signerKey === deviceId ? {} : { signerKey };
  const parsed = parseOpParts({ opId, hlc, deviceId, ...signer }, read("structure", structure), read("content", content));
  if (!parsed.ok) throw new Error(`a bootstrap op in the key file does not parse: ${parsed.error}`);
  return parsed.op;
}

/**
 * Re-appends the bootstrap ops when a Store write failed or was cut off after the key file write.
 * `ok` also when the relay has them (#32 clears them from the key file).
 */
export async function repairBootstrapOps(
  deps: Pick<SyncIdentityDeps, "crypto" | "store">,
): Promise<"ok" | "repaired" | "no-identity"> {
  const { crypto, store } = deps;
  if (crypto.group() === null) return "no-identity";
  const ops = crypto.pendingBootstrap()?.ops ?? [];
  const stored = await Promise.all(ops.map((op) => store.ops.header(op.header.opId)));
  if (stored.every((header) => header !== null)) return "ok";
  await appendOps(store, ops.map((op) => openOp(crypto, op)));
  return "repaired";
}
