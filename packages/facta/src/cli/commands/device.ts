import { parseArgs } from "node:util";
import { CURRENT_DEVICE, DeviceCommandError } from "../../app/device-errors.ts";
import type { DeviceRow } from "../../app/device-list.ts";
import { decodeHlc } from "../../core/hlc.ts";
import { factaPaths, type FactaPaths } from "../../home/paths.ts";
import { findDevice } from "../device-target.ts";
import type { DaemonControl } from "../exclusive.ts";
import { failed } from "../pairing-exit.ts";
import { localTime, printable } from "../printable.ts";
import { processIo } from "../prompts/sas.ts";

/* `facta device list`, `remove` and `reset`. Exit 0 done, 1 failed or refused, 2 usage. */

const USAGE = "usage: facta device list | facta device remove <name|id-prefix> [--yes] | facta device reset [--force]";
const LOCAL_QUESTION =
  "This device is in no sync group. It gets a new identity, and the memories written so far will stay on " +
  "this device only. Continue? [y/N] ";
const NO_GROUP = 'No sync group yet: run "facta init" in a terminal, or "facta join <code>".';
const SHORT_ID = 8;

export interface DeviceIo {
  readonly paths: FactaPaths;
  readonly out: (line: string) => void;
  readonly err: (line: string) => void;
  /** One line of input; null when it closed or the user interrupted. */
  readonly ask: (question: string) => Promise<string | null>;
  /** The daemon of this home; tests replace it. */
  readonly control?: DaemonControl;
}

function lines(rows: readonly DeviceRow[]): string[] {
  const names = rows.map((row) => printable(row.name));
  const width = Math.max(...names.map((name) => name.length));
  return rows.map((row, index) => {
    const by = row.addedByName === null ? "the recovery phrase" : printable(row.addedByName);
    const added = `added ${localTime(decodeHlc(row.addedAtHlc).wallMs)} by ${by}`;
    const marks = [row.status === "removed" ? "(removed)" : null, row.current ? "(this device)" : null];
    const name = (names[index] as string).padEnd(width);
    return [name, row.deviceId.slice(0, SHORT_ID), added, ...marks].filter((part) => part !== null).join("  ");
  });
}

type Command =
  | { readonly kind: "list" }
  | { readonly kind: "remove"; readonly target: string; readonly yes: boolean }
  | { readonly kind: "reset"; readonly force: boolean };

/** Null for anything that is not one of the three forms. */
function parse(args: readonly string[]): Command | null {
  try {
    const options = { yes: { type: "boolean" as const }, force: { type: "boolean" as const } };
    const { positionals, values } = parseArgs({ args: [...args], options, allowPositionals: true, strict: true });
    const [sub, target] = positionals;
    const { yes, force } = values;
    if (sub === "list" && positionals.length === 1 && yes === undefined && force === undefined) return { kind: "list" };
    if (sub === "reset" && positionals.length === 1 && yes === undefined) return { kind: "reset", force: force === true };
    if (sub !== "remove" || force !== undefined) return null;
    if (positionals.length !== 2 || target === undefined || target === "") return null;
    return { kind: "remove", target, yes: values.yes === true };
  } catch {
    return null;
  }
}

async function list(io: DeviceIo): Promise<number> {
  const { listDevicesAt } = await import("../wire.ts");
  const rows = await listDevicesAt(io.paths);
  if (rows.length === 0) io.out(NO_GROUP);
  else lines(rows).forEach(io.out);
  return 0;
}

/** The device meant, after saying why when it is not exactly one that can be removed. */
async function chosen(io: DeviceIo, target: string): Promise<DeviceRow | null> {
  const { listDevicesAt } = await import("../wire.ts");
  const found = findDevice(await listDevicesAt(io.paths), target);
  if (found.kind === "none") {
    io.err(`No device of the group matches "${printable(target)}". "facta device list" shows them.`);
    return null;
  }
  if (found.kind === "many") {
    io.err(`Several devices match "${printable(target)}":`);
    lines(found.rows).forEach(io.err);
    io.err("Use more of the id.");
    return null;
  }
  if (found.row.current) throw new DeviceCommandError(CURRENT_DEVICE);
  return found.row;
}

async function confirmed(io: DeviceIo, row: DeviceRow): Promise<boolean> {
  const question = `Remove ${printable(row.name)} (${row.deviceId.slice(0, SHORT_ID)}) from the sync group? [y/N] `;
  return agreed(io, question);
}

/** Only a yes; a closed input is a no. */
async function agreed(io: DeviceIo, question: string): Promise<boolean> {
  const answer = await io.ask(question);
  return answer !== null && /^y(es)?$/i.test(answer.trim());
}

async function reset(io: DeviceIo, force: boolean): Promise<number> {
  const { planResetAt, resetDeviceAt } = await import("../device-wire.ts");
  // Asked, and refused, before a running daemon is touched.
  const plan = await planResetAt(io.paths, force);
  if (plan === "local-only" && !(await agreed(io, LOCAL_QUESTION))) {
    io.out("Nothing was changed.");
    return 1;
  }
  const options = { force, localConfirmed: plan === "local-only", time: localTime };
  const { deviceId } = await resetDeviceAt(io.paths, options, { control: io.control, say: io.out });
  io.out(`This device has a new identity: ${deviceId.slice(0, SHORT_ID)}. Its memories and keys are unchanged.`);
  return 0;
}

async function remove(io: DeviceIo, target: string, yes: boolean): Promise<number> {
  const row = await chosen(io, target);
  if (row === null) return 1;
  if (!yes && !(await confirmed(io, row))) {
    io.out("Nothing was changed.");
    return 1;
  }
  const { removeDeviceAt } = await import("../device-wire.ts");
  const { notSent } = await removeDeviceAt(io.paths, row.deviceId);
  io.out(`Removed ${printable(row.name)}. It cannot read anything written from now on. What it already pulled stays readable on it.`);
  io.out("A device that has not synced since may still write with the old key until it does.");
  if (notSent === null) return 0;
  io.err(`The relay does not know yet: ${notSent}. Run "facta sync"; until then the removed device can still sync.`);
  return 1;
}

export async function runDevice(args: readonly string[], io: DeviceIo): Promise<number> {
  const command = parse(args);
  if (command === null) return failed(io, "device", new Error(USAGE), 2);
  try {
    if (command.kind === "list") return await list(io);
    if (command.kind === "reset") return await reset(io, command.force);
    return await remove(io, command.target, command.yes);
  } catch (error) {
    return failed(io, "device", error);
  }
}

export const run = (args: readonly string[]): Promise<number> => {
  const paths = factaPaths();
  return runDevice(args, {
    paths,
    out: (line) => void process.stdout.write(`${line}\n`),
    err: (line) => void process.stderr.write(`${line}\n`),
    // Made only when asked: it takes over Ctrl-C.
    ask: (question) => processIo(paths).ask(question),
  });
};
