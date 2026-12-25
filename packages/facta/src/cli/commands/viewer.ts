import { parseArgs } from "node:util";
import { factaPaths } from "../../home/paths.ts";
import type { MethodResult } from "../../ipc/methods.ts";
import { openDaemon } from "../daemon-probe.ts";
import { openUrl } from "../open-url.ts";

/*
 * `facta viewer [--no-open]`: asks the running daemon for a single-use URL, prints it and opens
 * it. It never starts the daemon. Exit 0, 1 when it cannot get a URL, 2 on usage.
 */

const NOT_RUNNING = "Facta daemon is not running. Start an agent tool or run: facta status";

interface ViewerDaemon {
  call(method: "viewer.launchCode", params: Record<string, never>): Promise<MethodResult<"viewer.launchCode">>;
  close(): void;
}

export interface ViewerIo {
  /** Null when no daemon is listening. */
  readonly connect: () => Promise<ViewerDaemon | null>;
  readonly open: (url: string) => Promise<boolean>;
  readonly out: (text: string) => void;
  readonly err: (text: string) => void;
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

async function launchUrl(io: ViewerIo): Promise<string | null> {
  const daemon = await io.connect();
  if (daemon === null) {
    io.err(NOT_RUNNING);
    return null;
  }
  try {
    return (await daemon.call("viewer.launchCode", {})).url;
  } finally {
    daemon.close();
  }
}

export async function runViewer(args: readonly string[], io: ViewerIo): Promise<number> {
  let noOpen: boolean;
  try {
    const options = { "no-open": { type: "boolean" } } as const;
    noOpen = parseArgs({ args: [...args], options, allowPositionals: false, strict: true }).values["no-open"] === true;
  } catch (error) {
    io.err(`facta viewer: ${messageOf(error)}`);
    return 2;
  }
  try {
    const url = await launchUrl(io);
    if (url === null) return 1;
    io.out(`Opening ${url}`);
    if (!noOpen && !(await io.open(url))) io.out("Open the URL above in your browser.");
    return 0;
  } catch (error) {
    io.err(`facta viewer: ${messageOf(error)}`);
    return 1;
  }
}

export async function run(args: readonly string[]): Promise<number> {
  return runViewer(args, {
    connect: async () => openDaemon(factaPaths()),
    open: (url) => openUrl(url),
    out: (text) => void process.stdout.write(`${text}\n`),
    err: (text) => void process.stderr.write(`${text}\n`),
  });
}
