import type { PairingGrant, PairingSession, PairingTranscript } from "../core/ports/pairing.ts";
import { GIVE_UP_JOIN, isAdmitted, NOT_ADMITTED } from "./admission.ts";
import {
  createChannel,
  fewTimes,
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
import { clearRegisteredOrigin, saveRegisteredOrigin } from "./sync/relay-origin.ts";

/*
 * The new device's half of pairing (docs/design.md, "Pairing"): steps 1, 3, 5, 7 and 9. Its own
 * unregistered group, if it has one, is held back from registration once the user agreed to give
 * it up, and discarded only once a verified grant has arrived. From the moment `j-identity` may
 * have left, the other device may add this one, so sync stays paused however the pairing ends.
 */

const ALREADY_IN_GROUP = "This device already belongs to a sync group.";
const DISCARD =
  "This device has its own sync group that no relay knows. Discard it, with its recovery phrase, and join?";
const UNKNOWN_CODE = 'This pairing code is not known to the relay or has expired. Run "facta pair" again.';
const NOT_CHECKED =
  'The first sync failed, so automatic sync is paused. Run "facta sync": it checks this device ' +
  "against the group's log and then turns sync back on.";
const FIRST_SYNC_FAILED = "Joined. The first sync failed; run facta sync.";
const DISCARDED_NOT_JOINED =
  'The own group of this device was discarded, but joining did not finish. Run "facta pair" on the other ' +
  'device, then "facta join" here.';
const LEFT_PAUSED =
  "Sync stays paused, because the other device may already have added this one. To go on, run " +
  `"facta pair" there again, then "facta join" here. ${GIVE_UP_JOIN}`;
const LEFT_UNCHECKED = 'Sync stays paused until this device is checked against the group\'s log: run "facta sync".';

export interface JoinerDeps extends PairingDeps {
  readonly deviceName: string;
  readonly relay: {
    /**
     * Saves the relay URL with sync paused, the state a pairing that ends early is left in once
     * the identity is out, and returns once no process will register this device's
     * own group, a registration already running included.
     */
    hold(url: string): Promise<void>;
    /** Saves the relay URL with automatic sync off, and which DeviceAdd is still to be checked. */
    save(url: string, deviceAddOpId: string): Promise<void>;
    /** The check passed: puts the sync mode back. */
    resume(): Promise<void>;
    /** Undoes `hold` and `save`. */
    restore(): Promise<void>;
  };
}

/** Throws once the relay has, or a registration has begun to give it, this device's own group. */
async function requireUnregistered(deps: JoinerDeps): Promise<void> {
  const bootstrap = deps.crypto.pendingBootstrap();
  if (bootstrap === null) throw new PairingRefusedError(ALREADY_IN_GROUP);
  // A registration that was cut short: the relay already has the group.
  for (const { header } of bootstrap.ops) {
    if ((await deps.store.sync.envelope(header.opId)) !== undefined) throw new PairingRefusedError(ALREADY_IN_GROUP);
  }
}

/** True when there is an unregistered group and the user agreed to discard it. */
async function agreeToDiscard(deps: JoinerDeps, ui: PairUi): Promise<boolean> {
  if (deps.crypto.group() === null) return false;
  await requireUnregistered(deps);
  if (!(await ui.confirm(DISCARD))) throw new PairingRefusedError("Nothing was changed.");
  return true;
}

/** Again just before the identity is sent: after it, the other device adds this one. */
async function requireStillFree(deps: JoinerDeps, discard: boolean): Promise<void> {
  if (discard) return requireUnregistered(deps);
  if (deps.crypto.group() !== null) throw new PairingRefusedError(ALREADY_IN_GROUP);
}

/** The bootstrap ops first: cut off in between, the daemon restores them from the key file. */
async function discardOwnGroup(deps: JoinerDeps): Promise<void> {
  const bootstrap = deps.crypto.pendingBootstrap();
  if (bootstrap === null) throw new PairingRefusedError(ALREADY_IN_GROUP); // registered meanwhile
  await deps.store.transact((tx) => {
    tx.ops.discardUnpushed(bootstrap.ops.map((op) => op.header.opId));
    clearRegisteredOrigin(tx);
  });
  await deps.crypto.abandonUnregisteredGroup();
}

/**
 * Steps 1, 3 and 5: commit to an ephemeral key, reveal it, decapsulate, and only then send the
 * nonce: nothing A sends before the digits can depend on it.
 */
async function exchange(deps: JoinerDeps, ui: PairUi, channel: Channel) {
  const { pairing } = deps.crypto;
  const { kemPublicKey, handle } = pairing.newEphemeral();
  const nonceJ = pairing.newNonce();
  const commitment = pairing.commitment(kemPublicKey, nonceJ);
  try {
    await channel.send("j-commit", { v: 1, commitment });
  } catch (error) {
    if (error instanceof PairingStop && error.reason === "timeout") ui.write(UNKNOWN_CODE);
    throw error;
  }
  const { nonce: nonceA } = await channel.receive("a-reveal");
  await channel.send("j-reveal", { v: 1, kemPublicKey });
  const { cipherText } = await channel.receive("a-encap");
  const secret = trusting(() => pairing.decapsulate(handle, cipherText));
  await channel.send("j-nonce", { v: 1, nonce: nonceJ });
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

async function sendIdentity(deps: JoinerDeps, channel: Channel, session: PairingSession): Promise<void> {
  const { deviceId, kemPublicKey } = deps.crypto.device();
  const identity = { deviceId, kemPublicKey, deviceName: deps.deviceName };
  const plaintext = new TextEncoder().encode(JSON.stringify(identity));
  await channel.send("j-identity", { v: 1, ...session.seal("j-identity", channel.mailboxId, plaintext) });
}

async function receiveGrant(deps: JoinerDeps, channel: Channel, session: PairingSession): Promise<PairingGrant> {
  const sealed = await channel.receive("a-grant");
  const grant = trusting(() => deps.crypto.pairing.parseGrant(session.open("a-grant", channel.mailboxId, sealed)));
  const holdsCurrent = grant.epochs.some((epoch) => epoch.epochId === grant.currentEpochId);
  if (!session.verifyGrant(grant) || !holdsCurrent) throw new PairingStop("protocol-error");
  return grant;
}

/** Step 9, keys: paused before the group is adopted, so nothing is pushed before the check. */
async function takeUpGroup(deps: JoinerDeps, grant: PairingGrant, relayUrl: string, discard: boolean): Promise<void> {
  const { crypto } = deps;
  await deps.relay.save(relayUrl, grant.deviceAddOpId);
  try {
    if (discard) await discardOwnGroup(deps);
    for (const { epochId, wrapped } of grant.epochs) await crypto.unwrapKey(epochId, wrapped);
    await crypto.adoptGroup({ syncGroupId: grant.syncGroupId, recovery: grant.recovery }, grant.currentEpochId);
    // The relay has this group, so from here on nothing is sent for it to any other origin.
    await saveRegisteredOrigin(deps.store, relayUrl);
  } catch (error) {
    if (discard && crypto.group() === null) throw new PairingRefusedError(DISCARDED_NOT_JOINED, { cause: error });
    throw error;
  }
}

/** False when the pull kept failing. A pull whose daemon then failed the check did work. */
async function firstPull(deps: JoinerDeps): Promise<boolean> {
  const pull = async (): Promise<void> => {
    await deps.sync.pull().catch((error: unknown) => {
      if (!(error instanceof Error) || error.message !== NOT_ADMITTED) throw error;
    });
  };
  return fewTimes(pull, deps.sleep, () => !deps.signal.aborted).then(
    () => true,
    () => false,
  );
}

/** "unchecked": the log could not be read. "refused": it was, and does not show this device. */
type Verdict = "admitted" | "unchecked" | "refused";

/** Step 9, the log: pull, check, and only then let sync run on its own. */
async function verifyAdmission(deps: JoinerDeps, ui: PairUi, grant: PairingGrant): Promise<Verdict> {
  if (!(await firstPull(deps))) {
    ui.write(NOT_CHECKED);
    return "unchecked";
  }
  const admission = { deviceAddOpId: grant.deviceAddOpId, deviceId: deps.deviceId };
  if (!(await isAdmitted(deps, admission))) return "refused";
  await deps.relay.resume();
  await deps.sync.run().catch(() => ui.write(FIRST_SYNC_FAILED));
  return "admitted";
}

interface Attempt {
  readonly discard: boolean;
  readonly relayUrl: string;
  /** `j-identity` was written, or may have been: its answer was lost. */
  identityOut: boolean;
  takenUp: boolean;
}

/** The last checks and writes before the other device can add this one, and that send. */
async function offerIdentity(deps: JoinerDeps, channel: Channel, session: PairingSession, attempt: Attempt) {
  // Saved already when there is an own group to hold back.
  if (!attempt.discard) await deps.relay.hold(attempt.relayUrl);
  await requireStillFree(deps, attempt.discard);
  attempt.identityOut = true;
  try {
    await sendIdentity(deps, channel, session);
  } catch (error) {
    // The channel's own stops mean that nothing was written.
    if (error instanceof PairingStop) attempt.identityOut = false;
    throw error;
  }
}

/** Steps 1 to 9, and what the group's log then said. */
async function joinOver(deps: JoinerDeps, ui: PairUi, channel: Channel, attempt: Attempt) {
  let verdict: Verdict = "admitted";
  const result = await runHandshake(channel, async () => {
    const { sas, session } = await exchange(deps, ui, channel);
    try {
      await requireMatch(deps, ui, sas);
      await offerIdentity(deps, channel, session, attempt);
      const grant = await receiveGrant(deps, channel, session);
      await takeUpGroup(deps, grant, attempt.relayUrl, attempt.discard);
      attempt.takenUp = true;
      verdict = await verifyAdmission(deps, ui, grant);
      const status = verdict === "unchecked" ? "unchecked" : "paired";
      return { status, deviceId: deps.deviceId };
    } finally {
      session.dispose();
    }
  });
  return { result, verdict: verdict as Verdict };
}

/** A pairing that ended early: the earlier settings, unless this device may have been added. */
async function leave(deps: JoinerDeps, ui: PairUi, identityOut: boolean): Promise<void> {
  if (!identityOut) return deps.relay.restore();
  const adopted = deps.crypto.group() !== null && deps.crypto.pendingBootstrap() === null;
  ui.write(adopted ? LEFT_UNCHECKED : LEFT_PAUSED);
}

export async function pairJoiner(
  deps: JoinerDeps,
  ui: PairUi,
  input: { readonly code: string; readonly relayUrl: string },
): Promise<PairResult> {
  const discard = await agreeToDiscard(deps, ui);
  const attempt: Attempt = { discard, relayUrl: input.relayUrl, identityOut: false, takenUp: false };
  try {
    if (discard) await deps.relay.hold(input.relayUrl);
    const channel = createChannel(deps, input.code, "j");
    const { result, verdict } = await joinOver(deps, ui, channel, attempt);
    if (verdict === "refused") throw new PairingRefusedError(NOT_ADMITTED);
    return result;
  } finally {
    if (!attempt.takenUp) await leave(deps, ui, attempt.identityOut);
  }
}
