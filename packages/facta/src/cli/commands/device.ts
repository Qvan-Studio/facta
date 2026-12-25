import { parseArgs } from "node:util";
import type { DeviceRow } from "../../app/device-list.ts";
import { decodeHlc } from "../../core/hlc.ts";
import { factaPaths, type FactaPaths } from "../../home/paths.ts";
import { failed } from "../pairing-exit.ts";
import { localTime, printable } from "../printable.ts";

/* `facta device list`: the devices of this device's group. Exit 0 done, 1 failed, 2 usage. */

const USAGE = "usage: facta device list";
const NO_GROUP = 'No sync group yet: run "facta init" in a terminal, or "facta join <code>".';
const SHORT_ID = 8;

export interface DeviceIo {
  readonly paths: FactaPaths;
  readonly out: (line: string) => void;
  readonly err: (line: string) => void;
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

export async function runDevice(args: readonly string[], io: DeviceIo): Promise<number> {
  try {
    const { positionals } = parseArgs({ args: [...args], options: {}, allowPositionals: true, strict: true });
    if (positionals.length !== 1 || positionals[0] !== "list") throw new Error(USAGE);
  } catch {
    return failed(io, "device", new Error(USAGE), 2);
  }
  try {
    const { listDevicesAt } = await import("../wire.ts");
    const rows = await listDevicesAt(io.paths);
    if (rows.length === 0) io.out(NO_GROUP);
    else lines(rows).forEach(io.out);
    return 0;
  } catch (error) {
    return failed(io, "device", error);
  }
}

export const run = (args: readonly string[]): Promise<number> =>
  runDevice(args, {
    paths: factaPaths(),
    out: (line) => void process.stdout.write(`${line}\n`),
    err: (line) => void process.stderr.write(`${line}\n`),
  });
