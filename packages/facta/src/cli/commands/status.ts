import { realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { parseArgs } from "node:util";
import { factaPaths } from "../../home/paths.ts";
import { stableNodePath } from "../install/node-path.ts";
import { createServiceFor } from "../service-access.ts";
import { gatherStatus, type StatusFacts } from "../status-report.ts";
import { renderStatus } from "../status-text.ts";

/*
 * `facta status [--json]`. Exit 0 in every state it can describe, 1 when it cannot, 2 on usage.
 */

export interface StatusIo {
  readonly facts: StatusFacts;
  readonly out: (text: string) => void;
  readonly err: (text: string) => void;
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export async function runStatus(args: readonly string[], io: StatusIo): Promise<number> {
  let json: boolean;
  try {
    const options = { json: { type: "boolean" } } as const;
    json = parseArgs({ args: [...args], options, allowPositionals: false, strict: true }).values.json === true;
  } catch (error) {
    io.err(`facta status: ${messageOf(error)}`);
    return 2;
  }
  try {
    // Only a person has seen the forks: a script that reads --json marks nothing.
    const report = await gatherStatus(io.facts, { markSeen: !json });
    io.out(json ? JSON.stringify(report) : renderStatus(report));
    return 0;
  } catch (error) {
    io.err(`facta status: ${messageOf(error)}`);
    return 1;
  }
}

export async function run(args: readonly string[]): Promise<number> {
  const err = (text: string): void => void process.stderr.write(`${text}\n`);
  let facts: StatusFacts;
  try {
    const paths = factaPaths();
    facts = {
      paths,
      env: process.env,
      userHome: homedir(),
      platform: process.platform,
      nodePath: await stableNodePath(process.execPath, realpath),
      service: createServiceFor(paths),
    };
  } catch (error) {
    err(`facta status: ${messageOf(error)}`);
    return 1;
  }
  return runStatus(args, { facts, out: (text) => void process.stdout.write(`${text}\n`), err });
}
