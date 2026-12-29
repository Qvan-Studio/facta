import { hostname } from "node:os";
import { parseArgs } from "node:util";
import { NOT_ROTATED, phraseUnknown, REFUSED } from "../../app/device-errors.ts";
import type { Rotation } from "../../app/recovery-rotate.ts";
import { loadConfig, relayOrigin } from "../../home/config.ts";
import { factaPaths, type FactaPaths } from "../../home/paths.ts";
import type { DaemonControl } from "../exclusive.ts";
import { failed } from "../pairing-exit.ts";
import { CLEAR_SCREEN, confirmPhrase, PromptClosedError } from "../prompts/recovery-phrase.ts";
import { restoreUi } from "../prompts/recovery-restore.ts";
import { terminalPrompt, type TerminalPrompt } from "../prompts/terminal.ts";

/*
 * `facta recovery restore` and `rotate`. Exit 0 done, 1 failed or refused, 2 usage. The phrase is
 * typed without an echo and there is no flag or variable that carries it.
 */

const USAGE = "usage: facta recovery restore [--relay <url>] [--group <id>] | facta recovery rotate";
/** Never echoes the value: a URL can carry a password. */
const BAD_RELAY = "--relay must be https://host[:port] (http: only for this machine)";
const NEEDS_RELAY = "--relay <url> is needed";
const NEEDS_TERMINAL = "Run this in a terminal: the recovery phrase is only typed or shown there.";
const NOT_A_PHRASE = "That is not a valid 24-word recovery phrase.";
const ATTEMPTS = 3;

export interface RecoveryIo {
  readonly paths: FactaPaths;
  readonly out: (line: string) => void;
  readonly err: (line: string) => void;
  readonly prompt: TerminalPrompt;
  /** The daemon of this home; tests replace it. */
  readonly control?: DaemonControl;
}

type Command =
  | { readonly kind: "restore"; readonly relay: string | null; readonly group: string | null }
  | { readonly kind: "rotate" };

/** A message never holds what was typed: an extra argument could be a phrase. */
function parse(args: readonly string[]): Command | { readonly error: string } {
  try {
    const options = { relay: { type: "string" as const }, group: { type: "string" as const } };
    const { values, positionals } = parseArgs({ args: [...args], options, allowPositionals: true, strict: true });
    const [sub] = positionals;
    if (positionals.length !== 1) return { error: USAGE };
    if (sub === "rotate" && values.relay === undefined && values.group === undefined) return { kind: "rotate" };
    if (sub !== "restore") return { error: USAGE };
    const relay = values.relay === undefined ? null : relayOrigin(values.relay);
    if (values.relay !== undefined && relay === null) return { error: BAD_RELAY };
    return { kind: "restore", relay, group: values.group ?? null };
  } catch {
    return { error: USAGE };
  }
}

/** The phrase, once it reads as one; three tries. */
async function askPhrase(prompt: TerminalPrompt, isValid: (phrase: string) => boolean): Promise<string | null> {
  for (let left = ATTEMPTS; left > 0; left--) {
    const phrase = await prompt.askHidden("Recovery phrase (24 words): ");
    if (isValid(phrase)) return phrase;
    prompt.write(`${NOT_A_PHRASE}\n`);
  }
  return null;
}

async function restore(io: RecoveryIo, relay: string | null, group: string | null): Promise<number> {
  if (!io.prompt.isInteractive) return failed(io, "recovery", new Error(NEEDS_TERMINAL));
  const relayUrl = relay ?? (await loadConfig(io.paths)).relay?.url;
  if (relayUrl === undefined) return failed(io, "recovery", new Error(NEEDS_RELAY), 2);
  const { isValidPhraseAt, planRestoreAt, restoreAt } = await import("../device-wire.ts");
  // Refused before the phrase is asked and before a running daemon is touched.
  await planRestoreAt(io.paths, relayUrl);
  const phrase = await askPhrase(io.prompt, isValidPhraseAt(io.paths));
  if (phrase === null) return failed(io, "recovery", new Error(NOT_A_PHRASE));
  const input = { relayUrl, group, phrase, deviceName: hostname() };
  const how = { control: io.control, say: io.out };
  const { unopenedKeys } = await restoreAt(io.paths, input, restoreUi(io.prompt, io.out), how);
  io.out("Restored. This device is in the sync group.");
  if (unopenedKeys > 0) {
    io.out(`${unopenedKeys} older key(s) could not be opened, so some old memories may stay unreadable here.`);
  }
  return 0;
}

/** Shows the new phrase and has it typed back; false when nothing is to happen. */
async function confirmed(prompt: TerminalPrompt, phrase: string, confirmPositions: readonly number[]): Promise<boolean> {
  const draft = { phrase, confirmPositions, commit: async () => undefined, discard: () => undefined };
  try {
    return await confirmPhrase(prompt, draft);
  } catch (error) {
    if (error instanceof PromptClosedError) return false;
    throw error;
  } finally {
    prompt.write(CLEAR_SCREEN);
  }
}

async function rotate(io: RecoveryIo): Promise<number> {
  if (!io.prompt.isInteractive) return failed(io, "recovery", new Error(NEEDS_TERMINAL));
  const { draftRotationAt, rotateAt } = await import("../device-wire.ts");
  const { phrase, confirmPositions } = await draftRotationAt(io.paths);
  if (!(await confirmed(io.prompt, phrase, confirmPositions))) return failed(io, "recovery", new Error(NOT_ROTATED));
  return reported(io, await rotateAt(io.paths, phrase, { control: io.control, say: io.out }));
}

/** What to say of a rotation that is in force with a part still missing on the relay. */
const partMissing = (notSent: string): string =>
  notSent === REFUSED
    ? `The relay does not have all of it: ${notSent}. A sync does not send it again; "facta status" lists what was refused.`
    : `The relay does not have all of it yet: ${notSent}. Run "facta sync".`;

/** Says the new phrase is in force only once the relay has said it has the rotation. */
function reported(io: RecoveryIo, { inForce, notSent }: Rotation): number {
  if (!inForce) {
    // Only the answer may be missing: the relay can have the rotation and count the new phrase already.
    io.err(phraseUnknown(notSent));
    return 1;
  }
  if (notSent !== null) io.err(partMissing(notSent));
  io.out("The new recovery phrase is in force. The old one no longer adds devices.");
  io.out("Anyone who has the old phrase and a copy of the relay's data can still read what was written before now.");
  return notSent === null ? 0 : 1;
}

export async function runRecovery(args: readonly string[], io: RecoveryIo): Promise<number> {
  const command = parse(args);
  if ("error" in command) return failed(io, "recovery", new Error(command.error), 2);
  try {
    if (command.kind === "rotate") return await rotate(io);
    return await restore(io, command.relay, command.group);
  } catch (error) {
    const closed = error instanceof PromptClosedError;
    return failed(io, "recovery", closed ? new Error("Nothing was changed.") : error);
  }
}

export const run = (args: readonly string[]): Promise<number> =>
  runRecovery(args, {
    paths: factaPaths(),
    out: (line) => void process.stdout.write(`${line}\n`),
    err: (line) => void process.stderr.write(`${line}\n`),
    prompt: terminalPrompt(process.stdin, process.stdout),
  });
