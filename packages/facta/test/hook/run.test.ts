import { rm, writeFile } from "node:fs/promises";
import { describe, expect, it, vi } from "vitest";
import { HOOK_BUDGET_MS, MAX_STDIN_BYTES, PROMPT_SEND_MAX_CHARS, type HookEvent } from "../../src/hook/events.ts";
import { runHook } from "../../src/hook/run.ts";
import { useTempDirs } from "../support/temp-dir.ts";
import { PID, PORT, corrupt, fakeIO, readyHome, type FakeIOOptions } from "./fake-io.ts";
import { SAMPLES } from "./samples.ts";

const answering = (status: number, json: unknown) => async () => ({ status, json });
const CONTEXT = answering(200, { additionalContext: "## Facta memories\n- Use pnpm" });
/** now() this close to the budget leaves a real timer of 30 ms. */
const nearlyOver = (event: HookEvent) => () => HOOK_BUDGET_MS[event] - 30;

describe("runHook", () => {
  const tempDir = useTempDirs();

  async function run(event: HookEvent, options: Partial<FakeIOOptions> = {}) {
    const home = await tempDir();
    await readyHome(home);
    const io = fakeIO({ home, stdin: SAMPLES[event], answer: CONTEXT, ...options });
    await runHook(event, io);
    return io;
  }

  it.each([
    ["session-start", "SessionStart", "/hooks/session-start"],
    ["prompt", "UserPromptSubmit", "/hooks/prompt"],
  ] as const)("%s prints exactly one JSON object", async (event, hookEventName, path) => {
    const io = await run(event);
    expect(io.stdout).toHaveLength(1);
    expect(JSON.parse(io.stdout[0] ?? "")).toEqual({
      hookSpecificOutput: { hookEventName, additionalContext: "## Facta memories\n- Use pnpm" },
    });
    expect(io.posts).toMatchObject([{ port: PORT, path }]);
    expect(io.posts[0]?.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  it.each([null, ""])("prints nothing when the context is %j", async (additionalContext) => {
    expect((await run("prompt", { answer: answering(200, { additionalContext }) })).stdout).toEqual([]);
  });

  it.each([
    ["session-start", { sessionId: "s-1", cwd: "/home/dev/widgets", source: "startup" }],
    ["prompt", { sessionId: "s-1", cwd: "/home/dev/widgets", prompt: "how do we run the tests" }],
    ["session-end", { sessionId: "s-1", cwd: "/home/dev/widgets", transcriptPath: "/home/dev/.claude/projects/p/s-1.jsonl", event: "session-end", reason: "other" }],
    ["stop", { sessionId: "s-1", cwd: "/home/dev/widgets", transcriptPath: "/home/dev/.claude/projects/p/s-1.jsonl", event: "stop" }],
  ] as const)("sends the %s body", async (event, body) => {
    expect((await run(event)).posts.map((post) => post.body)).toEqual([body]);
  });

  it.each(["session-end", "stop"] as const)("%s posts to session-end and prints nothing", async (event) => {
    const io = await run(event, { answer: answering(202, { queued: true }) });
    expect(io.posts.map((post) => post.path)).toEqual(["/hooks/session-end"]);
    expect(io.stdout).toEqual([]);
  });

  it.each([
    ["a 500", answering(500, { error: { code: "internal" } })],
    ["a 500 that looks like context", answering(500, { additionalContext: "x" })],
    ["a body that is not the schema", answering(200, { additionalContext: 7 })],
    ["a body that is not JSON", answering(200, undefined)],
    ["ECONNREFUSED", () => Promise.reject(Object.assign(new Error("connect"), { code: "ECONNREFUSED" }))],
  ])("prints nothing and does not throw on %s", async (_name, answer) => {
    const io = await run("prompt", { answer });
    expect(io.posts).toHaveLength(1);
    expect(io.stdout).toEqual([]);
    expect(io.stderr).toEqual([]);
  });

  it.each([
    ["garbage", "not json"],
    ["another event", SAMPLES.stop],
  ])("does not post for %s on stdin", async (_name, stdin) => {
    const io = await run("prompt", { stdin });
    expect(io.posts).toEqual([]);
    expect(io.stdout).toEqual([]);
  });

  it("asks for at most MAX_STDIN_BYTES and stays silent when stdin is over it", async () => {
    let asked = 0;
    const readStdin = async (maxBytes: number): Promise<string> => {
      asked = maxBytes;
      throw new RangeError("stdin too large");
    };
    const io = await run("prompt", { overrides: { readStdin } });
    expect(asked).toBe(MAX_STDIN_BYTES);
    expect(io.posts).toEqual([]);
  });

  it("writes usage, reading nothing, when stdin is a terminal", async () => {
    const readStdin = vi.fn(async () => "");
    const io = await run("prompt", { overrides: { stdinIsTTY: true, readStdin } });
    expect(readStdin).not.toHaveBeenCalled();
    expect(io.stderr.join("")).toContain("Usage");
    expect(io.stdout).toEqual([]);
  });

  it.each([
    ["no daemon.json", async (home: string) => rm(`${home}/daemon.json`)],
    ["a broken daemon.json", async (home: string) => corrupt(`${home}/daemon.json`)],
    ["no token", async (home: string) => rm(`${home}/token`)],
    ["a corrupt token", async (home: string) => writeFile(`${home}/token`, "short")],
    ["no HTTP port", async (home: string) => void (await readyHome(home, null))],
    ["port 0", async (home: string) => void (await readyHome(home, 0))],
  ])("does not post with %s", async (_name, damage) => {
    const home = await tempDir();
    await readyHome(home);
    await damage(home);
    const io = fakeIO({ home, stdin: SAMPLES.prompt, answer: CONTEXT });
    await runHook("prompt", io);
    expect(io.posts).toEqual([]);
    expect(io.stdout).toEqual([]);
  });

  it.each(["ESRCH", "EPERM"])("does not send the token when checking daemon.json's pid gives %s", async (code) => {
    const signalled: number[] = [];
    const signalProcess = (pid: number): void => {
      signalled.push(pid);
      throw Object.assign(new Error("kill"), { code });
    };
    const io = await run("prompt", { overrides: { signalProcess } });
    expect(signalled).toEqual([PID]);
    expect(io.posts).toEqual([]);
    expect(io.stdout).toEqual([]);
  });

  it("cuts the prompt to the send limit without splitting a surrogate pair, and keeps it out of the path", async () => {
    const prompt = `${"a".repeat(PROMPT_SEND_MAX_CHARS - 1)}\u{1F600} tail`;
    const io = await run("prompt", { stdin: { ...SAMPLES.prompt, prompt } });
    const sent = (io.posts[0]?.body as { prompt: string }).prompt;
    expect(sent).toBe("a".repeat(PROMPT_SEND_MAX_CHARS - 1));
    expect(io.posts[0]?.path).toBe("/hooks/prompt");
  });

  it("returns when the budget ends although post never answers, and aborts it", async () => {
    const never = (): Promise<never> => new Promise(() => undefined);
    const io = await run("prompt", { answer: never, overrides: { now: nearlyOver("prompt") } });
    expect(io.posts[0]?.signal.aborted).toBe(true);
    expect(io.stdout).toEqual([]);
  });

  it("returns when the budget ends although stdin never ends", async () => {
    let seen: AbortSignal | undefined;
    const readStdin = (_max: number, signal: AbortSignal): Promise<string> => {
      seen = signal;
      return new Promise(() => undefined);
    };
    const io = await run("prompt", { overrides: { readStdin, now: nearlyOver("prompt") } });
    expect(seen?.aborted).toBe(true);
    expect(io.posts).toEqual([]);
  });

  it("writes nothing when the answer comes after the budget", async () => {
    let release: () => void = () => undefined;
    const late = new Promise<{ status: number; json: unknown }>((resolve) => {
      release = () => resolve({ status: 200, json: { additionalContext: "late" } });
    });
    const io = await run("prompt", { answer: () => late, overrides: { now: nearlyOver("prompt") } });
    release();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(io.stdout).toEqual([]);
  });

  it("writes nothing when the clock passed the budget before the timer could fire", async () => {
    let elapsed = 0;
    const answer = async () => {
      elapsed = HOOK_BUDGET_MS.prompt; // as if the process had been suspended
      return { status: 200, json: { additionalContext: "late" } };
    };
    const io = await run("prompt", { answer, overrides: { now: () => elapsed } });
    expect(io.stdout).toEqual([]);
  });

  it("does nothing when the process is already older than the budget", async () => {
    const readStdin = vi.fn(async () => "");
    const io = await run("prompt", { overrides: { readStdin, now: () => HOOK_BUDGET_MS.prompt } });
    expect(readStdin).not.toHaveBeenCalled();
    expect(io.posts).toEqual([]);
  });

  it("reports only the error's name and code when FACTA_HOOK_DEBUG=1", async () => {
    const home = await tempDir();
    await readyHome(home);
    const answer = () => Promise.reject(Object.assign(new TypeError("secretmarker"), { code: "ECONNRESET" }));
    const io = fakeIO({ home, stdin: SAMPLES.prompt, answer, overrides: { env: { FACTA_HOME: home, FACTA_HOOK_DEBUG: "1" } } });
    await runHook("prompt", io);
    expect(io.stderr.join("")).toBe("facta hook: TypeError ECONNRESET\n");
  });
});
