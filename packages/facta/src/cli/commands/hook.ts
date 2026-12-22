import { HOOK_EVENTS, type HookEvent } from "../../hook/events.ts";
import { postJson } from "../../hook/http-client.ts";
import { HOOK_USAGE, runHook, type HookIO } from "../../hook/run.ts";
import { readAll, writeAll } from "../../hook/stdio.ts";

/*
 * `facta hook <event>`: what Claude Code runs. Every outcome is exit 0, since exit 2 would block the
 * user's prompt; stdout carries the one JSON object or nothing.
 */

export type HookArgs = { ok: true; event: HookEvent } | { ok: false };

/** The `facta hook` syntax. #26's registration parses the arguments it renders with this. */
export function parseHookArgs(args: readonly string[]): HookArgs {
  const event = HOOK_EVENTS.find((candidate) => candidate === args[0]);
  return event === undefined || args.length !== 1 ? { ok: false } : { ok: true, event };
}

function processIO(): HookIO {
  return {
    env: process.env,
    stdinIsTTY: process.stdin.isTTY === true,
    readStdin: (maxBytes, signal) => readAll(process.stdin, maxBytes, signal),
    writeStdout: (text) => writeAll(process.stdout, text),
    writeStderr: (text) => void process.stderr.write(text),
    post: postJson,
    signalProcess: (pid) => void process.kill(pid, 0),
    now: () => performance.now(),
  };
}

function failOpen(): void {
  const exit = (): void => process.exit(0);
  process.on("uncaughtException", exit);
  process.on("unhandledRejection", exit);
}

export async function run(args: readonly string[]): Promise<number> {
  failOpen();
  const parsed = parseHookArgs(args);
  if (!parsed.ok) process.stderr.write(HOOK_USAGE);
  else await runHook(parsed.event, processIO()).catch(() => undefined);
  return 0;
}
