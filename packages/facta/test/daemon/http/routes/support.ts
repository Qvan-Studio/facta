import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach } from "vitest";
import type { Logger, LogFields } from "../../../../src/daemon/log.ts";
import { bearer, httpCall, type HttpResult } from "../../../helpers/http-client.ts";
import { startTestDaemon, type StartTestDaemonOptions, type TestDaemon } from "../../../helpers/test-daemon.ts";

export const SCOPE = "repo:acme/widgets" as const;
export const CTX = { agent: "test-agent" };

export interface HookDaemon extends TestDaemon {
  post(path: string, body: unknown, headers?: Record<string, string>): Promise<HttpResult>;
  remember(text: string, scope?: typeof SCOPE | "global"): Promise<string>;
}

/** Daemons and temp directories that are removed after each test, also when it fails. */
export function useHookDaemons() {
  const cleanups: (() => Promise<unknown>)[] = [];
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  });

  async function dir(): Promise<string> {
    const made = await mkdtemp(join(tmpdir(), "f-repo-"));
    cleanups.push(() => rm(made, { recursive: true, force: true }));
    return made;
  }

  /** A directory that looks like a clone of acme/widgets (no git process is involved). */
  async function repo(): Promise<string> {
    const root = await dir();
    await mkdir(join(root, ".git"));
    await writeFile(join(root, ".git", "config"), '[remote "origin"]\n\turl = git@github.com:acme/widgets.git\n');
    return root;
  }

  async function start(options: StartTestDaemonOptions = {}): Promise<HookDaemon> {
    const daemon = await startTestDaemon(options);
    cleanups.push(() => daemon.stop());
    const port = daemon.httpPort ?? 0;
    return {
      ...daemon,
      post: (path, body, headers = bearer(daemon.token)) => httpCall({ port, method: "POST", path, headers, body }),
      remember: async (text, scope = SCOPE) => (await daemon.services.remember(CTX, { text, scope, source: "agent" })).id,
    };
  }

  return { start, dir, repo };
}

/** Every entry the daemon logs, as one string, so a test can search all of it for a marker. */
export function capturingLog(): { log: Logger; text: () => string } {
  const entries: string[] = [];
  const at = (level: string) => (msg: string, fields?: LogFields) => void entries.push(JSON.stringify({ level, msg, fields }));
  const log: Logger = {
    debug: at("debug"),
    info: at("info"),
    warn: at("warn"),
    error: at("error"),
    child: () => log,
  };
  return { log, text: () => entries.join("\n") };
}
