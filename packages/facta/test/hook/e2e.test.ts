import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { writeDaemonInfo } from "../../src/home/daemon-info.ts";
import { startTestDaemon, type TestDaemon } from "../helpers/test-daemon.ts";
import { SAMPLES } from "./samples.ts";

const MAIN = join(dirname(fileURLToPath(import.meta.url)), "../../src/cli/main.ts");
const BUDGET_MS = 1_000;
const PROCESS_SLACK_MS = 1_000;
/** A hook that never exits fails here with a message, not as a test timeout. */
const KILL_AFTER_MS = 10_000;

interface Outcome {
  code: number | null;
  stdout: string;
  stderr: string;
  ms: number;
}

interface HookProcess {
  args?: readonly string[];
  /** undefined leaves stdin open, like a caller that never finishes writing. */
  stdin?: string;
  closeStdout?: boolean;
}

describe("facta hook (process level)", () => {
  const cleanups: (() => Promise<unknown>)[] = [];
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  });

  function hook(home: string, options: HookProcess): Promise<Outcome> {
    const started = performance.now();
    const args = [MAIN, "hook", ...(options.args ?? ["prompt"])];
    const child = spawn(process.execPath, args, { env: { ...process.env, FACTA_HOME: home, FACTA_HOOK_DEBUG: "" } });
    const killer = setTimeout(() => child.kill("SIGKILL"), KILL_AFTER_MS);
    cleanups.push(async () => void child.kill("SIGKILL"));
    let stdout = "";
    let stderr = "";
    if (options.closeStdout === true) child.stdout.destroy();
    else child.stdout.setEncoding("utf8").on("data", (chunk: string) => void (stdout += chunk));
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => void (stderr += chunk));
    child.stdin.on("error", () => undefined);
    if (options.stdin !== undefined) child.stdin.end(options.stdin);
    return new Promise((resolve) =>
      child.once("close", (code) => {
        clearTimeout(killer);
        resolve({ code, stdout, stderr, ms: performance.now() - started });
      }),
    );
  }

  /** A test daemon on a home that outlives it, holding one memory. Its pid is this test's. */
  async function setup(): Promise<{ home: string; daemon: TestDaemon; stdin: string }> {
    const home = await mkdtemp(join(tmpdir(), "f-"));
    cleanups.push(() => rm(home, { recursive: true, force: true }));
    const daemon = await startTestDaemon({ home });
    cleanups.push(() => daemon.daemon.stop("test"));
    await daemon.services.remember({ agent: "test" }, { text: "alpha beta gamma delta", scope: "global", source: "agent" });
    const stdin = JSON.stringify({ ...SAMPLES.prompt, cwd: home, prompt: "alpha beta gamma delta" });
    return { home, daemon, stdin };
  }

  const silent = { code: 0, stdout: "" };

  it("prints the context as one JSON object", async () => {
    const { home, stdin } = await setup();
    const outcome = await hook(home, { stdin });
    expect(outcome).toMatchObject({ code: 0, stderr: "" });
    expect(JSON.parse(outcome.stdout)).toMatchObject({
      hookSpecificOutput: {
        hookEventName: "UserPromptSubmit",
        additionalContext: expect.stringContaining("alpha beta gamma delta") as string,
      },
    });
  });

  it("exits 0 and silent, within the budget, once the daemon is stopped", async () => {
    const { home, daemon, stdin } = await setup();
    await daemon.daemon.stop("test");
    const outcome = await hook(home, { stdin });
    expect(outcome).toMatchObject(silent);
    expect(outcome.ms).toBeLessThan(BUDGET_MS + PROCESS_SLACK_MS);
  });

  it("exits 0 and silent when daemon.json is left over from a dead process", async () => {
    const { home, daemon, stdin } = await setup();
    const dead = spawn(process.execPath, ["-e", ""]);
    await new Promise((resolve) => dead.once("exit", resolve));
    await writeDaemonInfo(daemon.paths, {
      pid: dead.pid ?? 0,
      httpPort: daemon.httpPort, // the port answers: only the dead pid can keep the hook away
      protocolVersion: "1.0",
      daemonVersion: "0.1.0",
      socketPath: daemon.socketPath,
      startedAt: "2026-01-01T00:00:00.000Z",
    });
    expect(await hook(home, { stdin })).toMatchObject(silent);
  });

  it("exits 0 within the budget although stdin is never closed", async () => {
    const { home } = await setup();
    const outcome = await hook(home, {});
    expect(outcome).toMatchObject(silent);
    expect(outcome.ms).toBeGreaterThan(BUDGET_MS - 100);
    expect(outcome.ms).toBeLessThan(BUDGET_MS + PROCESS_SLACK_MS);
  });

  it("exits 0 when its stdout is already closed", async () => {
    const { home, stdin } = await setup();
    expect(await hook(home, { stdin, closeStdout: true })).toMatchObject({ code: 0, stderr: "" });
  });

  it.each([
    ["no event", []],
    ["an unknown event", ["nope"]],
  ])("exits 0 with usage on stderr for %s", async (_name, args) => {
    const home = await mkdtemp(join(tmpdir(), "f-"));
    cleanups.push(() => rm(home, { recursive: true, force: true }));
    const outcome = await hook(home, { args, stdin: "" });
    expect(outcome).toMatchObject(silent);
    expect(outcome.stderr).toContain("Usage: facta hook");
  });

  it("exits 0 and silent for garbage on stdin", async () => {
    const { home } = await setup();
    expect(await hook(home, { stdin: "{not json" })).toMatchObject(silent);
  });
});
