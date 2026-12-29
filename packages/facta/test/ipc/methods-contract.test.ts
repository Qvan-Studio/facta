import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createFakeEmbedder } from "../../src/adapters/embedder-fake/fake-embedder.ts";
import { createMemoryStore } from "../../src/adapters/memory/index.ts";
import {
  CallContextSchema,
  ContextInputSchema,
  createMemoryService,
  ForgetInputSchema,
  HistoryInputSchema,
  PinInputSchema,
  RecallInputSchema,
  RememberInputSchema,
  UpdateInputSchema,
  type MemoryService,
} from "../../src/app/index.ts";
import { buildMethodHandlers, type HandlerContext } from "../../src/daemon/ipc/handlers.ts";
import { METHODS, type MethodName, type MethodParams } from "../../src/ipc/methods.ts";
import { FakeClock } from "../support/fake-clock.ts";

/**
 * Holds METHODS and the services equal. The handlers see services that parse every input with the
 * service's own exported schema (all strict, so a stray `cwd` or `pinned` fails) before the real
 * service runs; each result must then parse with the method's result schema.
 */
function checkedServices(real: MemoryService): MemoryService {
  const parsed = <T>(schema: { parse(value: unknown): T }, ctx: unknown, input: unknown): void => {
    CallContextSchema.parse(ctx);
    schema.parse(input);
  };
  return {
    ...real,
    remember: (ctx, input) => (parsed(RememberInputSchema, ctx, input), real.remember(ctx, input)),
    recall: (ctx, input) => (parsed(RecallInputSchema, ctx, input), real.recall(ctx, input)),
    update: (ctx, input) => (parsed(UpdateInputSchema, ctx, input), real.update(ctx, input)),
    forget: (ctx, input) => (parsed(ForgetInputSchema, ctx, input), real.forget(ctx, input)),
    pin: (ctx, input) => (parsed(PinInputSchema, ctx, input), real.pin(ctx, input)),
    context: (ctx, input) => (parsed(ContextInputSchema, ctx, input), real.context(ctx, input)),
    history: (ctx, input) => (parsed(HistoryInputSchema, ctx, input), real.history(ctx, input)),
  };
}

describe("METHODS and the services agree", () => {
  const dirs: string[] = [];
  afterEach(async () => {
    await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
  });

  async function setup() {
    const cwd = await mkdtemp(join(tmpdir(), "f-"));
    dirs.push(cwd);
    await mkdir(join(cwd, ".git"));
    await writeFile(join(cwd, ".git", "config"), '[remote "origin"]\n\turl = git@github.com:Acme/Widgets.git\n');
    const device = { deviceId: "d".repeat(43), syncGroupId: "g".repeat(22) };
    const real = createMemoryService({
      store: createMemoryStore(),
      embedder: createFakeEmbedder(),
      clock: new FakeClock(Date.UTC(2026, 0, 1)),
      device,
    });
    const handlers = buildMethodHandlers({
      services: checkedServices(real),
      embedWorker: { kick: () => undefined },
      // The sync methods are checked against a real daemon in test/daemon/sync-e2e-inprocess.test.ts:
      // every reply there is parsed with METHODS by the client.
      sync: {} as HandlerContext["sync"],
      status: () =>
        Promise.resolve({
          pid: 1,
          daemonVersion: "0.1.0",
          protocolVersion: "1.0",
          httpPort: null,
          startedAt: "2026-12-15T10:00:00.000Z",
          embedBacklog: 0,
          deviceId: device.deviceId,
          memories: { total: 0, byScope: [] },
        }),
      viewerLaunch: () =>
        Promise.resolve({
          url: `http://127.0.0.1:4711/viewer#code=${"a".repeat(43)}`,
          expiresAt: "2026-12-15T10:01:00.000Z",
        }),
      requestShutdown: () => undefined,
    });
    return { cwd, handlers };
  }

  /** Validates `params` with the table, runs the handler and validates the result with the table. */
  async function roundTrip<M extends MethodName>(
    handlers: Awaited<ReturnType<typeof setup>>["handlers"],
    method: M,
    params: MethodParams<M>,
  ): Promise<unknown> {
    const checkedParams = METHODS[method].params.parse(params) as never;
    const raw: unknown = await (handlers[method] as (p: never) => Promise<unknown>)(checkedParams);
    return METHODS[method].result.parse(raw);
  }

  it("serves every post-auth method with results that parse", async () => {
    const { cwd, handlers } = await setup();
    const ctx = { cwd, agent: "claude-code", sessionId: "s-1" };

    const remembered = (await roundTrip(handlers, "memory.remember", {
      ctx,
      text: "Use pnpm in this repo",
      kind: "convention",
      tags: ["tooling"],
    })) as { id: string; scope: string };
    expect(remembered.scope).toBe("repo:acme/widgets");

    const recalled = (await roundTrip(handlers, "memory.recall", { ctx, query: "pnpm", limit: 5, scope: "all" })) as {
      memories: Array<{ id: string }>;
    };
    expect(recalled.memories.map((m) => m.id)).toContain(remembered.id);

    const updated = (await roundTrip(handlers, "memory.update", { ctx, id: remembered.id, text: "Use pnpm 9 in this repo" })) as {
      id: string;
    };
    expect((await roundTrip(handlers, "memory.pin", { ctx, id: updated.id, pinned: true }))).toEqual({ changed: true });
    const context = (await roundTrip(handlers, "memory.context", { ctx })) as { text: string };
    expect(context.text).toContain("pnpm");
    const history = (await roundTrip(handlers, "memory.history", { ctx, id: updated.id })) as { versions: unknown[] };
    expect(history.versions.length).toBeGreaterThanOrEqual(2);
    expect(await roundTrip(handlers, "memory.forget", { ctx, id: updated.id })).toMatchObject({ status: "forgotten" });
    expect(await roundTrip(handlers, "viewer.launchCode", {})).toMatchObject({ expiresAt: "2026-12-15T10:01:00.000Z" });
    expect(await roundTrip(handlers, "daemon.status", {})).toMatchObject({ pid: 1 });
    expect(await roundTrip(handlers, "daemon.shutdown", {})).toEqual({ ok: true });
  });

  it("hands the create token of sync.register to sync", async () => {
    const given: unknown[] = [];
    const sync = {
      register: (options: unknown) => (given.push(options), Promise.resolve("registered" as const)),
    } as unknown as HandlerContext["sync"];
    const handlers = buildMethodHandlers({ sync } as HandlerContext);
    const createToken = ["test", "create-token"].join("-");
    expect(await roundTrip(handlers, "sync.register", { createToken })).toEqual({ result: "registered" });
    expect(await roundTrip(handlers, "sync.register", {})).toEqual({ result: "registered" });
    expect(given).toEqual([{ createToken }, {}]);
  });

  it("covers every entry of the METHODS table", () => {
    expect(Object.keys(METHODS).sort()).toEqual(
      [
        "daemon.shutdown",
        "daemon.status",
        "memory.context",
        "memory.forget",
        "memory.history",
        "memory.pin",
        "memory.recall",
        "memory.remember",
        "memory.update",
        "sync.forksSeen",
        "sync.ignoredSeen",
        "sync.addDevice",
        "sync.removeDevice",
        "sync.pull",
        "sync.push",
        "sync.register",
        "sync.run",
        "sync.status",
        "viewer.launchCode",
      ].sort(),
    );
  });
});
