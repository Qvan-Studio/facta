import { writeFile } from "node:fs/promises";
import { factaPaths, type FactaPaths } from "../../src/home/paths.ts";
import { ensureToken } from "../../src/home/token.ts";
import { writeDaemonInfo } from "../../src/home/daemon-info.ts";
import type { HookIO } from "../../src/hook/run.ts";

export const PORT = 4567;
export const PID = 4242;

/** A home with a token and a daemon.json, as a running daemon leaves it. */
export async function readyHome(home: string, httpPort: number | null = PORT): Promise<FactaPaths> {
  const paths = factaPaths({ FACTA_HOME: home });
  await ensureToken(paths);
  await writeDaemonInfo(paths, {
    pid: PID,
    httpPort,
    protocolVersion: "1.0",
    daemonVersion: "0.1.0",
    socketPath: paths.socket,
    startedAt: "2026-01-01T00:00:00.000Z",
  });
  return paths;
}

export const corrupt = (path: string): Promise<void> => writeFile(path, "{", { mode: 0o600 });

export interface FakeIO extends HookIO {
  stdout: string[];
  stderr: string[];
  posts: { port: number; path: string; token: string; body: unknown; signal: AbortSignal }[];
}

export interface FakeIOOptions {
  home: string;
  stdin: unknown; // sent as is when a string, as JSON otherwise
  answer?: (signal: AbortSignal) => Promise<{ status: number; json: unknown }>;
  overrides?: Partial<HookIO>;
}

export function fakeIO(options: FakeIOOptions): FakeIO {
  const { stdin, answer = async () => ({ status: 200, json: { additionalContext: null } }) } = options;
  const io: FakeIO = {
    stdout: [],
    stderr: [],
    posts: [],
    env: { FACTA_HOME: options.home },
    stdinIsTTY: false,
    readStdin: async () => (typeof stdin === "string" ? stdin : JSON.stringify(stdin)),
    writeStdout: async (text) => void io.stdout.push(text),
    writeStderr: (text) => void io.stderr.push(text),
    post: async (port, path, token, body, signal) => {
      io.posts.push({ port, path, token, body, signal });
      return answer(signal);
    },
    signalProcess: () => undefined,
    now: () => 0,
    ...options.overrides,
  };
  return io;
}
