import type { DeviceAddStructure } from "../core/op/types.ts";
import { TransportError, type Clock, type Crypto, type PairingMailbox, type Store } from "../core/ports/index.ts";
import type { PairingAbortReason, PairingMessages, PairingSlot } from "../core/ports/pairing.ts";
import type { KeyEpochEvent } from "./key-epochs.ts";

/*
 * What both sides of pairing share: the result, the screen, and the mailbox as a channel that
 * polls, watches for the other side's abort and gives up with the mailbox's life.
 */

export type PairResult =
  | { readonly status: "paired"; readonly deviceId: string }
  | { readonly status: "aborted"; readonly reason: PairingAbortReason | "code-in-use" }
  /** The joiner holds the group's keys, but could not read its log to check that it was added. */
  | { readonly status: "unchecked"; readonly deviceId: string };

export interface PairUi {
  /** The initiator's mailbox code, to type on the new device. */
  showCode(code: string): void;
  /** Six digits. Null when the input closed or the user interrupted. */
  confirmSas(sas: string): Promise<boolean | null>;
  confirm(question: string): Promise<boolean>;
  write(line: string): void;
}

/** Sync cycles, run by the daemon when there is one: two processes must not push at once. */
export interface PairSync {
  /** `commitDeviceAdd`, by the daemon when there is one: one clock stamps this device's ops. */
  addDevice(structure: DeviceAddStructure): Promise<string>;
  push(): Promise<unknown>;
  pull(): Promise<unknown>;
  /** Registers a pending group, pushes and pulls. */
  run(): Promise<unknown>;
}

export interface PairingDeps {
  readonly crypto: Crypto;
  readonly store: Store;
  readonly clock: Clock;
  readonly mailbox: PairingMailbox;
  readonly sync: PairSync;
  readonly deviceId: string;
  readonly sleep: (ms: number) => Promise<void>;
  /** Aborted by Ctrl-C. */
  readonly signal: AbortSignal;
  readonly log: (event: KeyEpochEvent) => void;
}

/** Why pairing was refused or could not finish; the message is ours and is shown to the user. */
export class PairingRefusedError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "PairingRefusedError";
  }
}

/** Ends the handshake. `announce`: write our abort slot, so the other side stops waiting. */
export class PairingStop extends Error {
  readonly reason: PairingAbortReason | "code-in-use";
  readonly announce: boolean;

  constructor(reason: PairingAbortReason | "code-in-use", announce = true) {
    super(`pairing stopped: ${reason}`);
    this.name = "PairingStop";
    this.reason = reason;
    this.announce = announce;
  }
}

const POLL_MS = 1_000;
const MAILBOX_LIFE_MS = 600_000;
const FEW_TRIES = 5;
const BACKOFF_MS = 1_000;
const MAX_WAIT_MS = 30_000;
const TRANSIENT: ReadonlySet<string> = new Set(["offline", "rate-limited", "server"]);

/**
 * `call`, a few times over an error that may pass: the relay's transient ones, and any that is not
 * the relay's own (a daemon slow to answer). `mayWait` says whether there is time for the next try.
 */
export async function fewTimes<T>(
  call: () => Promise<T>,
  sleep: PairingDeps["sleep"],
  mayWait: (waitMs: number) => boolean,
): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await call();
    } catch (error) {
      const relayError = error instanceof TransportError ? error : null;
      const lasting = relayError !== null && !TRANSIENT.has(relayError.kind);
      const wait = Math.min(relayError?.retryAfterMs ?? BACKOFF_MS * 2 ** (attempt - 1), MAX_WAIT_MS);
      if (lasting || attempt >= FEW_TRIES || !mayWait(wait)) throw error;
      await sleep(wait);
    }
  }
}

export interface Channel {
  readonly mailboxId: string;
  send<S extends PairingSlot>(slot: S, body: PairingMessages[S]): Promise<void>;
  receive<S extends PairingSlot>(slot: S): Promise<PairingMessages[S]>;
  /** Stops here when interrupted, with under `marginMs` of the mailbox left, or the other side gone. */
  stillOpen(marginMs?: number): Promise<void>;
  /** `fewTimes` within the mailbox's life; the first try is made even after it. */
  persist<T>(call: () => Promise<T>): Promise<T>;
  /** `send` that neither an interrupt nor the deadline stops: for what must follow a committed op. */
  deliver<S extends PairingSlot>(slot: S, body: PairingMessages[S]): Promise<void>;
  /** Best effort. */
  abort(reason: PairingAbortReason): Promise<void>;
}

type ChannelDeps = Pick<PairingDeps, "mailbox" | "clock" | "sleep" | "signal">;

/** The mailbox of one pairing, until its life ends or the user interrupts. */
function waiter({ clock, sleep, signal }: ChannelDeps) {
  const deadline = clock.wallMs() + MAILBOX_LIFE_MS;
  const check = (marginMs = 0): void => {
    if (signal.aborted) throw new PairingStop("cancelled");
    if (clock.wallMs() + marginMs >= deadline) throw new PairingStop("timeout");
  };
  /** `call`, again after a relay that is busy or away. */
  async function patiently<T>(call: () => Promise<T>, retried: ReadonlySet<string>): Promise<T> {
    for (;;) {
      try {
        return await call();
      } catch (error) {
        if (!(error instanceof TransportError) || !retried.has(error.kind)) throw error;
        await sleep(error.retryAfterMs ?? POLL_MS);
        check();
      }
    }
  }
  const persist = <T>(call: () => Promise<T>): Promise<T> =>
    fewTimes(call, sleep, (waitMs) => clock.wallMs() + waitMs < deadline);
  return { check, patiently, persist };
}

type Waiter = ReturnType<typeof waiter>;

type AbortSlot = "a-abort" | "j-abort";

/** Stops when the other side has written its abort slot. */
async function heedAbort({ mailbox }: ChannelDeps, { patiently }: Waiter, mailboxId: string, other: AbortSlot) {
  const aborted = await patiently(() => mailbox.getSlot(mailboxId, other), TRANSIENT);
  if (aborted === "invalid") throw new PairingStop("protocol-error");
  if (aborted !== null && aborted !== "expired") throw new PairingStop(aborted.reason, false);
}

/** Two flat slot messages with the same fields. */
function sameMessage(stored: unknown, sent: object): boolean {
  const text = (message: object): string => JSON.stringify(Object.entries(message).sort());
  return typeof stored === "object" && stored !== null && text(stored) === text(sent);
}

/** One write after the last check. An earlier try whose answer was lost shows as `taken`. */
async function deliverSlot<S extends PairingSlot>(
  { mailbox }: ChannelDeps,
  at: { readonly mailboxId: string; readonly slot: S; readonly body: PairingMessages[S] },
): Promise<void> {
  const written = await mailbox.putSlot(at.mailboxId, at.slot, at.body);
  if (written === "ok") return;
  if (written === "taken" && sameMessage(await mailbox.getSlot(at.mailboxId, at.slot), at.body)) return;
  throw new TransportError(written === "expired" ? "gone" : "conflict", `the mailbox did not take ${at.slot}`);
}

/** One look at the awaited slot, and at the other side's abort slot when it is still empty. */
async function poll<S extends PairingSlot>(
  deps: ChannelDeps,
  wait: Waiter,
  at: { readonly mailboxId: string; readonly slot: S; readonly other: AbortSlot },
): Promise<PairingMessages[S] | null> {
  const { mailbox } = deps;
  const { patiently } = wait;
  const message = await patiently(() => mailbox.getSlot(at.mailboxId, at.slot), TRANSIENT);
  if (message === "expired") throw new PairingStop("timeout", false);
  if (message === "invalid") throw new PairingStop("protocol-error");
  if (message !== null) return message;
  await heedAbort(deps, wait, at.mailboxId, at.other);
  return null;
}

export function createChannel(deps: ChannelDeps, mailboxId: string, side: "a" | "j"): Channel {
  const { mailbox, sleep } = deps;
  const wait = waiter(deps);
  const other = side === "a" ? "j-abort" : "a-abort";
  return {
    mailboxId,
    async send(slot, body) {
      wait.check();
      // Only a refusal is retried: a lost answer would make a second write look like another's.
      const written = await wait.patiently(() => mailbox.putSlot(mailboxId, slot, body), new Set(["rate-limited"]));
      if (written === "expired") throw new PairingStop("timeout", false);
      if (written === "ok") return;
      // Someone else committed first: the mailbox is theirs, so nothing more is written to it.
      if (slot === "j-commit") throw new PairingStop("code-in-use", false);
      throw new PairingStop("protocol-error");
    },
    async receive(slot) {
      for (;;) {
        wait.check();
        const message = await poll(deps, wait, { mailboxId, slot, other });
        if (message !== null) return message;
        await sleep(POLL_MS);
      }
    },
    async stillOpen(marginMs) {
      await heedAbort(deps, wait, mailboxId, other);
      wait.check(marginMs);
    },
    persist: wait.persist,
    deliver: (slot, body) => wait.persist(() => deliverSlot(deps, { mailboxId, slot, body })),
    abort: async (reason) => {
      await mailbox.putSlot(mailboxId, `${side}-abort`, { v: 1, reason }).catch(() => undefined);
    },
  };
}

/** Runs one side. However it ends without pairing, the other side is told. */
export async function runHandshake(channel: Channel, body: () => Promise<PairResult>): Promise<PairResult> {
  try {
    return await body();
  } catch (error) {
    if (!(error instanceof PairingStop)) {
      await channel.abort("protocol-error");
      throw error;
    }
    if (error.announce && error.reason !== "code-in-use") await channel.abort(error.reason);
    return { status: "aborted", reason: error.reason };
  }
}

/** Both users compare the digits; anything but a yes stops here. */
export async function requireMatch(deps: Pick<PairingDeps, "signal">, ui: PairUi, sas: string): Promise<void> {
  const answer = await ui.confirmSas(sas);
  if (deps.signal.aborted || answer === null) throw new PairingStop("cancelled");
  if (!answer) throw new PairingStop("codes-dont-match");
}

/** `work` on what the other side sent: a failure there is its protocol error. */
export function trusting<T>(work: () => T | null): T {
  let result: T | null;
  try {
    result = work();
  } catch {
    throw new PairingStop("protocol-error");
  }
  if (result === null) throw new PairingStop("protocol-error");
  return result;
}
