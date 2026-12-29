import { structureSchema } from "../core/op/schemas.ts";
import type { DeviceAddStructure } from "../core/op/types.ts";
import {
  MAX_SLOT_BYTES,
  type PairingIdentity,
  type PairingSealed,
  type PairingSession,
  type PairingTranscript,
} from "../core/ports/pairing.ts";
import { reduceGroup } from "../core/reduce/reduce-group.ts";
import { absorbKeyEpochs } from "./key-epochs.ts";
import {
  createChannel,
  PairingRefusedError,
  PairingStop,
  requireMatch,
  runHandshake,
  trusting,
  type Channel,
  type PairingDeps,
  type PairResult,
  type PairUi,
} from "./pairing-channel.ts";
import { MAX_EPOCH_DEVICES } from "./trust-ops.ts";

/*
 * The existing device's half of pairing (docs/design.md, "Pairing"): steps 2, 4, 6 and 8.
 * Nothing long-term and no key leaves before the user confirmed the digits.
 */

const NO_GROUP = 'This device has no sync group yet; run "facta init" in a terminal.';
const NOT_REGISTERED = "This device's sync group is not registered on the relay yet; run facta sync.";
const ADDED_WITHOUT_KEYS =
  'The new device was added to the group, but it received no keys. Run "facta sync", then pair it again.';
const KEYS_UNCONFIRMED =
  "The new device was added to the group, but it may not have received its keys. " +
  'If it did not join, run "facta sync", then pair it again.';
export const ADD_UNCONFIRMED =
  "The connection to the Facta daemon was lost while it added the new device, so it may have been " +
  'added. It received no keys. Run "facta device list": if it is listed, run "facta sync", then ' +
  '"facta pair" again; if not, run "facta pair" again.';
const TOO_MANY_EPOCHS =
  "This group has too many key epochs for their keys to fit in one pairing message, so no device was added.";

const GROUP_FULL =
  `This group already has ${MAX_EPOCH_DEVICES} devices, the most one key epoch can hold, so no device was added. ` +
  'Remove one first with "facta device remove".';

/** The key file is read again at most once a second: how a daemon's registration shows here. */
const KEY_REREAD_MS = 1_100;
/** What must be left of the mailbox's life to add the device: the push comes before the grant. */
const GRANT_MARGIN_MS = 30_000;
/** Stands in for the DeviceAdd's id while the grant's size is checked: every op id is this long. */
const UNBUILT_OP_ID = "00000000-0000-7000-8000-000000000000";

/** Refuses when the log, as it is now, has no place for one more device. */
async function requirePlace({ crypto, store }: PairingDeps): Promise<void> {
  const group = crypto.group();
  if (group === null) throw new PairingRefusedError(NO_GROUP);
  const { trust } = reduceGroup(await store.ops.groupOps(), group.recovery.signPublicKey);
  if (trust.trusted.length >= MAX_EPOCH_DEVICES) throw new PairingRefusedError(GROUP_FULL);
}

/** The group is on the relay, up to date and not full before a code is shown. */
async function requireGroup(deps: PairingDeps): Promise<void> {
  if (deps.crypto.group() === null) throw new PairingRefusedError(NO_GROUP);
  await deps.sync.run();
  if (deps.crypto.pendingBootstrap() !== null) {
    await deps.sleep(KEY_REREAD_MS);
    if (deps.crypto.pendingBootstrap() !== null) throw new PairingRefusedError(NOT_REGISTERED);
  }
  await requirePlace(deps);
}

/**
 * Steps 1 to 6: the commitment, the reveals and the encapsulation. The key is checked against the
 * commitment only with J's nonce, which J sends once it has our ciphertext; no digits before that.
 */
async function exchange(deps: PairingDeps, channel: Channel) {
  const { pairing } = deps.crypto;
  const { commitment } = await channel.receive("j-commit");
  const nonceA = pairing.newNonce();
  await channel.send("a-reveal", { v: 1, nonce: nonceA });
  const { kemPublicKey } = await channel.receive("j-reveal");
  const { cipherText, secret } = trusting(() => pairing.encapsulate(kemPublicKey));
  await channel.send("a-encap", { v: 1, cipherText });
  const { nonce: nonceJ } = await channel.receive("j-nonce");
  if (!pairing.checkCommitment(commitment, kemPublicKey, nonceJ)) throw new PairingStop("protocol-error");
  const transcript: PairingTranscript = {
    v: 1,
    mailboxId: channel.mailboxId,
    commitment,
    nonceA,
    kemPublicKey,
    nonceJ,
    cipherText,
  };
  const hash = pairing.transcriptHash(transcript);
  return { sas: pairing.sas(hash), session: pairing.session(secret, hash) };
}

async function receiveIdentity(deps: PairingDeps, channel: Channel, session: PairingSession): Promise<PairingIdentity> {
  const sealed = await channel.receive("j-identity");
  const identity = trusting(() =>
    deps.crypto.pairing.parseIdentity(session.open("j-identity", channel.mailboxId, sealed)),
  );
  const recoveryKey = deps.crypto.group()?.recovery.signPublicKey;
  if (identity.deviceId === deps.deviceId || identity.deviceId === recoveryKey) throw new PairingStop("protocol-error");
  await channel.stillOpen(); // the joiner may have given up since it sent this
  return identity;
}

function deviceAddFor({ deviceId: key, kemPublicKey, deviceName: name }: PairingIdentity): DeviceAddStructure {
  const structure: DeviceAddStructure = { type: "device-add/v1", key, kemPublicKey, name };
  if (!structureSchema.safeParse(structure).success) throw new PairingStop("protocol-error");
  return structure;
}

/** Every epoch key wrapped to the new device: the `a-grant` for a given DeviceAdd. */
function draftGrant(deps: PairingDeps, channel: Channel, session: PairingSession, kemPublicKey: string) {
  const { crypto, deviceId } = deps;
  const group = crypto.group();
  if (group === null) throw new PairingRefusedError(NO_GROUP);
  const currentEpochId = crypto.currentEpochId() as string;
  const epochs = trusting(() =>
    crypto.epochIds().map((epochId) => ({ epochId, wrapped: crypto.wrapKey(epochId, kemPublicKey) })),
  );
  return (deviceAddOpId: string): PairingSealed => {
    const signed = session.signGrant({
      type: "facta-pairing-grant",
      syncGroupId: group.syncGroupId,
      grantorDeviceId: deviceId,
      deviceAddOpId,
      recovery: group.recovery,
      currentEpochId,
      epochs,
    });
    const plaintext = new TextEncoder().encode(JSON.stringify(signed));
    return { v: 1, ...session.seal("a-grant", channel.mailboxId, plaintext) };
  };
}

/** The DeviceAdd to the relay: no key leaves before it has been accepted. */
async function publish(deps: PairingDeps, opId: string): Promise<void> {
  await absorbKeyEpochs({ ...deps, localDeviceId: deps.deviceId });
  await deps.sync.push();
  const waiting = await deps.store.sync.outboxCount(deps.deviceId);
  const unpushed = await deps.store.sync.outbox(deps.deviceId, Math.max(1, waiting));
  // An op the relay has another version of leaves the outbox too, and is recorded as rejected.
  const count = await deps.store.sync.rejectedCount();
  const refused = await deps.store.sync.rejected(Math.max(1, count));
  if ([...unpushed, ...refused].some((entry) => entry.opId === opId)) {
    throw new Error("the relay did not accept the DeviceAdd");
  }
}

/** `work` after the DeviceAdd: what still fails is said in our own words. */
async function afterAdd(message: string, work: Promise<unknown>): Promise<void> {
  try {
    await work;
  } catch (error) {
    throw new PairingRefusedError(message, { cause: error });
  }
}

/**
 * Step 8: DeviceAdd first, then the grant. Everything that can refuse does so before the
 * DeviceAdd is committed; after it, neither an interrupt nor the deadline holds the keys back.
 */
async function grant(deps: PairingDeps, channel: Channel, session: PairingSession, identity: PairingIdentity) {
  const structure = deviceAddFor(identity);
  const grantFor = draftGrant(deps, channel, session, identity.kemPublicKey);
  if (JSON.stringify(grantFor(UNBUILT_OP_ID)).length > MAX_SLOT_BYTES) throw new PairingRefusedError(TOO_MANY_EPOCHS);
  await requirePlace(deps); // another device may have been paired meanwhile
  await channel.stillOpen(GRANT_MARGIN_MS);
  const opId = await deps.sync.addDevice(structure);
  await afterAdd(ADDED_WITHOUT_KEYS, channel.persist(() => publish(deps, opId)));
  await afterAdd(KEYS_UNCONFIRMED, channel.deliver("a-grant", grantFor(opId)));
}

export async function pairInitiator(deps: PairingDeps, ui: PairUi): Promise<PairResult> {
  await requireGroup(deps);
  const { mailboxId } = await deps.mailbox.createMailbox();
  const channel = createChannel(deps, mailboxId, "a");
  ui.showCode(mailboxId);
  return runHandshake(channel, async () => {
    const { sas, session } = await exchange(deps, channel);
    try {
      await requireMatch(deps, ui, sas);
      const identity = await receiveIdentity(deps, channel, session);
      await grant(deps, channel, session, identity);
      return { status: "paired", deviceId: identity.deviceId };
    } finally {
      session.dispose();
    }
  });
}
