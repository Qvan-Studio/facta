import { parseArgs } from "node:util";
import { loadConfig, relayOrigin } from "../../home/config.ts";
import { factaPaths } from "../../home/paths.ts";
import { exitFor, failed } from "../pairing-exit.ts";
import { pairingUi, parseCode, processIo, type PairingIo } from "../prompts/sas.ts";

/* `facta join <code> [--relay <url>]`: on the new device. Exit 0 joined, 1 aborted or refused, 2 usage,
 * 3 paired but not checked against the group's log. */

const USAGE = "usage: facta join <code> [--relay <url>], with the code facta pair printed";
/** Never echoes the value: a URL can carry a password. */
const BAD_RELAY = "--relay must be https://host[:port] (http: only for this machine)";
const NEEDS_RELAY = "--relay <url> is needed: facta pair prints the whole command";

function parse(args: readonly string[]): { code: string; relay: string | null } | { error: string } {
  try {
    const options = { relay: { type: "string" } } as const;
    const { values, positionals } = parseArgs({ args: [...args], options, allowPositionals: true, strict: true });
    const code = positionals.length === 1 ? parseCode(positionals[0] as string) : null;
    if (code === null) return { error: USAGE };
    const relay = values.relay === undefined ? null : relayOrigin(values.relay);
    if (values.relay !== undefined && relay === null) return { error: BAD_RELAY };
    return { code, relay };
  } catch {
    return { error: USAGE };
  }
}

export async function runJoin(args: readonly string[], io: PairingIo): Promise<number> {
  const parsed = parse(args);
  if ("error" in parsed) return failed(io, "join", new Error(parsed.error), 2);
  try {
    const relayUrl = parsed.relay ?? (await loadConfig(io.paths)).relay?.url;
    if (relayUrl === undefined) return failed(io, "join", new Error(NEEDS_RELAY), 2);
    const { joinFromHere } = await import("../wire.ts");
    const input = { code: parsed.code, relayUrl };
    const result = await joinFromHere(io.paths, input, pairingUi(io, () => ""), io.signal);
    return exitFor(io, result, "Joined. This device is in the sync group.");
  } catch (error) {
    return failed(io, "join", error);
  }
}

export const run = (args: readonly string[]): Promise<number> => runJoin(args, processIo(factaPaths()));
