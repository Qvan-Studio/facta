import { ContextResponseSchema } from "../ipc/hook-api.ts";
import { daemonEndpoint } from "./daemon-endpoint.ts";
import { HOOK_BUDGET_MS, MAX_STDIN_BYTES, type HookEvent } from "./events.ts";
import type { postJson } from "./http-client.ts";
import { contextOutput } from "./output.ts";
import { hookRequest } from "./request.ts";

export interface HookIO {
  env: NodeJS.ProcessEnv;
  stdinIsTTY: boolean;
  readStdin(maxBytes: number, signal: AbortSignal): Promise<string>;
  writeStdout(text: string): Promise<void>;
  writeStderr(text: string): void;
  post: typeof postJson;
  /** `process.kill(pid, 0)`: throws unless the pid is a live process of this user. */
  signalProcess(pid: number): void;
  /** Milliseconds since the process started. */
  now(): number;
}

export const HOOK_USAGE = "Usage: facta hook <session-start|prompt|session-end|stop>, with Claude Code's hook JSON on stdin\n";

/** Everything up to the output: the text to print, or null. */
async function exchange(event: HookEvent, io: HookIO, signal: AbortSignal): Promise<string | null> {
  const request = hookRequest(event, await io.readStdin(MAX_STDIN_BYTES, signal));
  if (request === null) return null;
  const daemon = await daemonEndpoint(io.env, io.signalProcess);
  if (daemon === null || signal.aborted) return null;
  const answer = await io.post(daemon.port, request.path, daemon.token, request.body, signal);
  if (answer.status !== 200 || (event !== "session-start" && event !== "prompt")) return null;
  const parsed = ContextResponseSchema.safeParse(answer.json);
  if (!parsed.success || !parsed.data.additionalContext) return null;
  return contextOutput(event, parsed.data.additionalContext);
}

/** Name and code only: a message could quote the prompt. */
function report(io: HookIO, error: unknown): void {
  if (io.env.FACTA_HOOK_DEBUG !== "1") return;
  const code = (error as { code?: unknown } | null)?.code;
  const name = error instanceof Error ? error.name : "unknown";
  io.writeStderr(`facta hook: ${typeof code === "string" ? `${name} ${code}` : name}\n`);
}

/** Runs `exchange` under an abort that fires when the event's budget ends. */
async function withinBudget(event: HookEvent, io: HookIO, ms: number): Promise<string | null> {
  const abort = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const expired = new Promise<null>((resolve) => {
    timer = setTimeout(() => {
      abort.abort();
      resolve(null);
    }, ms);
  });
  try {
    return await Promise.race([exchange(event, io, abort.signal), expired]);
  } finally {
    clearTimeout(timer);
  }
}

/** The client flow. Fails open: never throws, and prints nothing when anything goes wrong or is late. */
export async function runHook(event: HookEvent, io: HookIO): Promise<void> {
  if (io.stdinIsTTY) return io.writeStderr(HOOK_USAGE);
  const budget = HOOK_BUDGET_MS[event];
  const left = budget - io.now();
  if (left <= 0) return;
  try {
    const output = await withinBudget(event, io, left);
    // A started write is awaited to its end: cutting it would leave half an object on stdout.
    if (output !== null && io.now() < budget) await io.writeStdout(output);
  } catch (error) {
    report(io, error);
  }
}
