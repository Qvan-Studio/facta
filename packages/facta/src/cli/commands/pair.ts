import { parseArgs } from "node:util";
import { loadConfig } from "../../home/config.ts";
import { npxCommand } from "../../home/npx-command.ts";
import { factaPaths } from "../../home/paths.ts";
import { FACTA_VERSION } from "../../ipc/version.ts";
import { exitFor, failed, NO_RELAY } from "../pairing-exit.ts";
import { pairingUi, processIo, type PairingIo } from "../prompts/sas.ts";

/* `facta pair`: on a device of the group. Exit 0 paired, 1 aborted or refused, 2 usage. */

export async function runPair(args: readonly string[], io: PairingIo): Promise<number> {
  try {
    parseArgs({ args: [...args], options: {}, allowPositionals: false, strict: true });
  } catch (error) {
    return failed(io, "pair", error, 2);
  }
  try {
    const relayUrl = (await loadConfig(io.paths)).relay?.url;
    if (relayUrl === undefined) return failed(io, "pair", new Error(NO_RELAY));
    // With this version: the two devices must not run different releases in the middle of pairing.
    const ui = pairingUi(io, (code) => npxCommand(`join ${code} --relay ${relayUrl}`, FACTA_VERSION));
    const { pairFromHere } = await import("../wire.ts");
    const result = await pairFromHere(io.paths, relayUrl, ui, io.signal);
    return exitFor(io, result, "Paired. The new device has this group's keys.");
  } catch (error) {
    return failed(io, "pair", error);
  }
}

export const run = (args: readonly string[]): Promise<number> => runPair(args, processIo(factaPaths()));
