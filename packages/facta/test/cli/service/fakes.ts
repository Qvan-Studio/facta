import type { ExecResult } from "../../../src/cli/exec.ts";
import { decodeText } from "../../../src/cli/service/escape.ts";
import type { ServiceDeps, ServiceFs } from "../../../src/cli/service/types.ts";

/* A recording exec and an in-memory file system: nothing here reaches a service manager. */

export interface FakeSystem {
  readonly deps: ServiceDeps;
  /** Every command, and every shutdown of the daemon, in order. */
  readonly calls: string[];
  readonly files: Map<string, Uint8Array>;
  /** What the next commands answer, by the first matching prefix of "program args"; else success. */
  readonly answers: [prefix: string, result: ExecResult][];
  daemonAnswers: boolean;
  read(path: string): string | null;
  put(path: string, text: string): void;
}

export const ok = (stdout = ""): ExecResult => ({ code: 0, stdout, stderr: "" });
export const fail = (code: number | null = 1, stderr = "failed"): ExecResult => ({ code, stdout: "", stderr });

export function fakeSystem(overrides: Partial<ServiceDeps> & Pick<ServiceDeps, "home" | "userHome">): FakeSystem {
  const calls: string[] = [];
  const files = new Map<string, Uint8Array>();
  const answers: FakeSystem["answers"] = [];
  const fs: ServiceFs = {
    read: async (path) => {
      const bytes = files.get(path);
      return bytes === undefined ? null : decodeText(bytes);
    },
    write: async (path, content) => void files.set(path, Buffer.from(content)),
    mkdir: async () => undefined,
    remove: async (path) => void files.delete(path),
  };
  const system: FakeSystem = {
    calls,
    files,
    answers,
    daemonAnswers: false,
    read: (path) => (files.has(path) ? decodeText(files.get(path) as Uint8Array) : null),
    put: (path, text) => void files.set(path, Buffer.from(text)),
    deps: {
      exec: async (program, args) => {
        const command = [program, ...args].join(" ");
        calls.push(command);
        return answers.find(([prefix]) => command.startsWith(prefix))?.[1] ?? ok();
      },
      fs,
      user: { uid: 501, username: "alex", domain: "DESKTOP" },
      daemon: {
        answers: async () => system.daemonAnswers,
        shutdownAndWait: async (timeoutMs) => void calls.push(`daemon.shutdownAndWait ${timeoutMs}`),
      },
      env: {},
      sleep: async () => undefined,
      ...overrides,
    },
  };
  return system;
}
