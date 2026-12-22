import { request } from "node:http";
import { describe, expect, it, vi } from "vitest";
import { touchKinds } from "../../../contract/memory-service/harness.ts";
import { bearer, httpCall } from "../../../helpers/http-client.ts";
import { capturingLog, useHookDaemons } from "./support.ts";

const START = "/hooks/session-start";
const PROMPT_PATH = "/hooks/prompt";
const PROMPT = "alpha beta gamma delta";

const startBody = (cwd: string, sessionId = "s-1") => ({ sessionId, cwd, source: "startup" });
const promptBody = (cwd: string, prompt = PROMPT, sessionId = "s-1") => ({ sessionId, cwd, prompt });
const contextOf = (json: unknown): string | null => (json as { additionalContext: string | null }).additionalContext;

describe("POST /hooks/prompt", () => {
  const { start, repo } = useHookDaemons();

  it("injects a matching memory once per session, and again after the next session start", async () => {
    const daemon = await start();
    const cwd = await repo();
    await daemon.remember(PROMPT);
    expect(contextOf((await daemon.post(PROMPT_PATH, promptBody(cwd))).json)).toContain(PROMPT);
    expect((await daemon.post(PROMPT_PATH, promptBody(cwd))).json).toEqual({ additionalContext: null });
    expect(contextOf((await daemon.post(PROMPT_PATH, promptBody(cwd, PROMPT, "s-2"))).json)).toContain(PROMPT);
    await daemon.post(START, startBody(cwd));
    // The session start injected it, so the prompt does not repeat it.
    expect((await daemon.post(PROMPT_PATH, promptBody(cwd))).json).toEqual({ additionalContext: null });
  });

  it("can inject again after a session start that did not include the memory", async () => {
    let empty = false;
    const daemon = await start();
    const cwd = await repo();
    await daemon.remember(PROMPT);
    const real = daemon.services.context;
    daemon.services.context = (ctx, input) => (empty ? Promise.resolve({ text: "", includedIds: [], warnings: [] }) : real(ctx, input));
    await daemon.post(PROMPT_PATH, promptBody(cwd));
    empty = true;
    await daemon.post(START, startBody(cwd));
    expect(contextOf((await daemon.post(PROMPT_PATH, promptBody(cwd))).json)).toContain(PROMPT);
  });

  it("marks what it injects as surfaced, not used", async () => {
    const daemon = await start();
    const id = await daemon.remember(PROMPT);
    await daemon.post(PROMPT_PATH, promptBody(await repo()));
    expect(await touchKinds(daemon.deps.store)).toEqual(["surfaced"]);
    const usage = (await daemon.deps.store.usage.usage([id as never])).get(id as never);
    expect(usage?.lastSurfacedAt).not.toBeNull();
    expect(usage?.lastUsedAt).toBeNull();
  });

  it("answers null when two candidates are too close, and for a short prompt", async () => {
    const daemon = await start();
    const cwd = await repo();
    // Four memories, each one word away from the prompt: equal scores and no margin anywhere.
    for (const last of ["one", "two", "three", "four"]) await daemon.remember(`alpha beta gamma ${last}`);
    expect((await daemon.post(PROMPT_PATH, promptBody(cwd))).json).toEqual({ additionalContext: null });
    const recall = vi.spyOn(daemon.services, "promptRecall");
    expect((await daemon.post(PROMPT_PATH, promptBody(cwd, "  abc    "))).json).toEqual({ additionalContext: null });
    expect(recall).not.toHaveBeenCalled();
  });

  it("surfaces and records nothing when recall answers after the deadline", async () => {
    let finish: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (finish = resolve));
    let late = false;
    const daemon = await start();
    const cwd = await repo();
    const id = await daemon.remember(PROMPT);
    const real = daemon.services.promptRecall;
    daemon.services.promptRecall = async (input) => {
      if (!late) {
        late = true;
        await gate;
      }
      return real(input);
    };
    const surface = vi.spyOn(daemon.services, "surface");
    expect((await daemon.post(PROMPT_PATH, promptBody(cwd))).json).toEqual({ additionalContext: null });
    finish();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(surface).not.toHaveBeenCalled();
    expect(await touchKinds(daemon.deps.store)).toEqual([]);
    // Nothing was recorded for the session either: the next prompt injects it.
    expect(contextOf((await daemon.post(PROMPT_PATH, promptBody(cwd))).json)).toContain(PROMPT);
    expect(surface).toHaveBeenCalledWith([id]);
  });

  it("surfaces nothing when the hook goes away before recall answers", async () => {
    let finish: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (finish = resolve));
    let entered: () => void = () => undefined;
    const reached = new Promise<void>((resolve) => (entered = resolve));
    const daemon = await start();
    const cwd = await repo();
    await daemon.remember(PROMPT);
    const real = daemon.services.promptRecall;
    daemon.services.promptRecall = async (input) => {
      entered();
      await gate;
      return real(input);
    };
    const surface = vi.spyOn(daemon.services, "surface");
    const body = JSON.stringify(promptBody(cwd));
    const req = request({
      host: "127.0.0.1",
      port: daemon.httpPort ?? 0,
      method: "POST",
      path: PROMPT_PATH,
      headers: { ...bearer(daemon.token), "content-type": "application/json", "content-length": String(Buffer.byteLength(body)) },
      agent: false,
    });
    req.on("error", () => undefined);
    req.end(body);
    await reached;
    req.destroy();
    // A round trip after the destroy gives the server time to see the closed connection.
    await httpCall({ port: daemon.httpPort ?? 0, headers: bearer(daemon.token) });
    await new Promise((resolve) => setTimeout(resolve, 50));
    finish();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(surface).not.toHaveBeenCalled();
  });

  it("still answers by the deadline, with the text, when surfacing is stuck", async () => {
    const daemon = await start({ services: { surface: () => new Promise(() => undefined) } });
    await daemon.remember(PROMPT);
    const res = await daemon.post(PROMPT_PATH, promptBody(await repo()));
    expect(contextOf(res.json)).toContain(PROMPT);
  });

  it("logs a late failure by name, without an unhandled rejection", async () => {
    const captured = capturingLog();
    let fail: (error: Error) => void = () => undefined;
    const daemon = await start({
      log: captured.log,
      services: { promptRecall: () => new Promise((_, reject) => (fail = reject)) },
    });
    expect((await daemon.post(PROMPT_PATH, promptBody(await repo()))).json).toEqual({ additionalContext: null });
    fail(new TypeError("secretmarker"));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(captured.text()).toContain("TypeError");
    expect(captured.text()).not.toContain("secretmarker");
  });
});
