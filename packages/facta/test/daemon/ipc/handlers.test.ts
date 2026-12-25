import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ConflictError,
  InvalidInputError,
  NotFoundError,
  WritesBlockedError,
  type CallContext,
  type MemoryService,
} from "../../../src/app/index.ts";
import { ClockAheadError } from "../../../src/core/ports/clock.ts";
import { NoRepositoryScopeError } from "../../../src/daemon/errors.ts";
import { buildMethodHandlers, type MethodHandlers } from "../../../src/daemon/ipc/handlers.ts";
import { connectDaemon, DaemonCallError, type DaemonClient } from "../../../src/ipc/client.ts";
import { JsonRpcCode } from "../../../src/ipc/jsonrpc.ts";
import { startTestDaemon, type TestDaemon } from "../../helpers/test-daemon.ts";

const ID = "0190a000-0000-7000-8000-000000000001";
const CTX = { agent: "claude-code", sessionId: "s-1" };

interface Calls {
  remember: Array<{ ctx: CallContext; input: Record<string, unknown> }>;
  recall: Array<{ ctx: CallContext; input: Record<string, unknown> }>;
  other: string[];
}

function spyServices(): { services: MemoryService; calls: Calls } {
  const calls: Calls = { remember: [], recall: [], other: [] };
  const services = {
    remember: (ctx: CallContext, input: Record<string, unknown>) => {
      calls.remember.push({ ctx, input });
      return Promise.resolve({ id: ID, action: "created", revisedId: null, related: [], similar: [], redactions: [], warnings: [] });
    },
    recall: (ctx: CallContext, input: Record<string, unknown>) => {
      calls.recall.push({ ctx, input });
      return Promise.resolve({ memories: [], warnings: [] });
    },
    update: () => (calls.other.push("update"), Promise.resolve({ id: ID, revisedId: ID, redactions: [], warnings: [] })),
    forget: () => (calls.other.push("forget"), Promise.resolve({ status: "forgotten", versions: [ID] })),
    pin: () => (calls.other.push("pin"), Promise.resolve({ changed: true })),
    context: () => (calls.other.push("context"), Promise.resolve({ text: "", includedIds: [], warnings: [] })),
    history: () => (calls.other.push("history"), Promise.resolve({ versions: [], events: [] })),
  } as unknown as MemoryService;
  return { services, calls };
}

/** Each call is recorded by name; the loop behind it has its own tests. */
function spySync(calls: string[] = []) {
  const run = { pushed: 1, pulled: 2, held: 0, rejected: 0, conflicts: 0 };
  return {
    addDevice: () => (calls.push("addDevice"), Promise.resolve(ID)),
    removeDevice: (deviceId: string) => (calls.push(`remove ${deviceId}`), Promise.resolve({ removed: [deviceId], notSent: null })),
    push: () => (calls.push("push"), Promise.resolve(run)),
    pull: (dryRun: boolean) => (calls.push(dryRun ? "preview" : "pull"), Promise.resolve(run)),
    run: (resync: boolean) => (calls.push(resync ? "resync" : "run"), Promise.resolve(run)),
    register: () => (calls.push("register"), Promise.resolve("registered" as const)),
    status: () => (calls.push("status"), Promise.reject(new Error("not used"))),
    forksSeen: (ids: readonly string[]) => (calls.push(`seen ${ids.length}`), Promise.resolve()),
    ignoredSeen: (ids: readonly string[]) => (calls.push(`ignored ${ids.length}`), Promise.resolve()),
  };
}

describe("buildMethodHandlers", () => {
  const dirs: string[] = [];
  afterEach(async () => {
    await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
  });

  async function gitDir(remote: string | null): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), "f-"));
    dirs.push(dir);
    await mkdir(join(dir, ".git"));
    if (remote !== null) await writeFile(join(dir, ".git", "config"), `[remote "origin"]\n\turl = ${remote}\n`);
    return dir;
  }

  function build(): { handlers: MethodHandlers; calls: Calls; kick: ReturnType<typeof vi.fn>; shutdown: ReturnType<typeof vi.fn> } {
    const { services, calls } = spyServices();
    const kick = vi.fn();
    const shutdown = vi.fn();
    const handlers = buildMethodHandlers({
      services,
      embedWorker: { kick },
      sync: spySync(),
      status: () => Promise.reject(new Error("not used")),
      viewerLaunch: () => Promise.reject(new Error("not used")),
      requestShutdown: shutdown,
    });
    return { handlers, calls, kick, shutdown };
  }

  it("defaults remember's source to agent and passes the agent and session to the service, without cwd", async () => {
    const { handlers, calls } = build();
    const cwd = await gitDir("git@github.com:Acme/Widgets.git");
    await handlers["memory.remember"]({ ctx: { ...CTX, cwd }, text: "Use pnpm in this repo" });
    expect(calls.remember[0]?.input).toMatchObject({ source: "agent", scope: "repo:acme/widgets" });
    expect(calls.remember[0]?.ctx).toEqual(CTX);
    expect(Object.keys(calls.remember[0]?.ctx ?? {})).not.toContain("cwd");
  });

  it("keeps an explicit manual source", async () => {
    const { handlers, calls } = build();
    await handlers["memory.remember"]({ ctx: CTX, text: "x", source: "manual" });
    expect(calls.remember[0]?.input.source).toBe("manual");
  });

  it("defaults remember's scope to global outside a repository", async () => {
    const { handlers, calls } = build();
    const cwd = await gitDir(null);
    const result = await handlers["memory.remember"]({ ctx: { ...CTX, cwd }, text: "x" });
    expect(calls.remember[0]?.input.scope).toBe("global");
    expect(result.scope).toBe("global");
  });

  it("refuses scope 'repo' without a repository with NoRepositoryScopeError", async () => {
    const { handlers, calls, kick } = build();
    const cwd = await gitDir(null);
    await expect(handlers["memory.remember"]({ ctx: { ...CTX, cwd }, text: "x", scope: "repo" })).rejects.toBeInstanceOf(
      NoRepositoryScopeError,
    );
    await expect(handlers["memory.remember"]({ ctx: CTX, text: "x", scope: "repo" })).rejects.toBeInstanceOf(NoRepositoryScopeError);
    expect(calls.remember).toHaveLength(0);
    expect(kick).not.toHaveBeenCalled();
  });

  it("maps recall's scope: repo, global and all", async () => {
    const { handlers, calls } = build();
    const cwd = await gitDir("https://github.com/acme/widgets");
    const ctx = { ...CTX, cwd };
    await handlers["memory.recall"]({ ctx, query: "q", scope: "repo" });
    await handlers["memory.recall"]({ ctx, query: "q", scope: "global" });
    await handlers["memory.recall"]({ ctx, query: "q" });
    await handlers["memory.recall"]({ ctx, query: "q", scope: "all", limit: 3 });
    expect(calls.recall.map((c) => c.input)).toEqual([
      { query: "q", currentScope: "repo:acme/widgets", scopes: ["repo:acme/widgets"] },
      { query: "q", currentScope: "repo:acme/widgets", scopes: ["global"] },
      { query: "q", currentScope: "repo:acme/widgets" },
      { query: "q", currentScope: "repo:acme/widgets", limit: 3 },
    ]);
  });

  it("refuses recall scope 'repo' without a repository", async () => {
    const { handlers } = build();
    await expect(handlers["memory.recall"]({ ctx: CTX, query: "q", scope: "repo" })).rejects.toBeInstanceOf(NoRepositoryScopeError);
  });

  it("kicks the embed worker after each successful write and not after reads", async () => {
    const { handlers, kick } = build();
    await handlers["memory.remember"]({ ctx: CTX, text: "x" });
    await handlers["memory.update"]({ ctx: CTX, id: ID, text: "y" });
    await handlers["memory.forget"]({ ctx: CTX, id: ID });
    await handlers["memory.pin"]({ ctx: CTX, id: ID, pinned: true });
    expect(kick).toHaveBeenCalledTimes(4);
    await handlers["memory.recall"]({ ctx: CTX, query: "q" });
    await handlers["memory.context"]({ ctx: CTX });
    await handlers["memory.history"]({ ctx: CTX, id: ID });
    expect(kick).toHaveBeenCalledTimes(4);
  });

  it("does not kick when the service throws", async () => {
    const kick = vi.fn();
    const handlers = buildMethodHandlers({
      services: { remember: () => Promise.reject(new ConflictError()) } as unknown as MemoryService,
      embedWorker: { kick },
      sync: spySync(),
      status: () => Promise.reject(new Error("not used")),
      viewerLaunch: () => Promise.reject(new Error("not used")),
      requestShutdown: () => undefined,
    });
    await expect(handlers["memory.remember"]({ ctx: CTX, text: "x" })).rejects.toBeInstanceOf(ConflictError);
    expect(kick).not.toHaveBeenCalled();
  });

  it("maps pin's `pinned` to the service's `value` and update's source default", async () => {
    const seen: Array<Record<string, unknown>> = [];
    const handlers = buildMethodHandlers({
      services: {
        pin: (_ctx: CallContext, input: Record<string, unknown>) => (seen.push(input), Promise.resolve({ changed: false })),
        update: (_ctx: CallContext, input: Record<string, unknown>) => (
          seen.push(input), Promise.resolve({ id: ID, revisedId: ID, redactions: [], warnings: [] })
        ),
      } as unknown as MemoryService,
      embedWorker: { kick: () => undefined },
      sync: spySync(),
      status: () => Promise.reject(new Error("not used")),
      viewerLaunch: () => Promise.reject(new Error("not used")),
      requestShutdown: () => undefined,
    });
    await handlers["memory.pin"]({ ctx: CTX, id: ID, pinned: false });
    await handlers["memory.update"]({ ctx: CTX, id: ID, text: "t" });
    expect(seen).toEqual([
      { id: ID, value: false },
      { id: ID, text: "t", source: "agent" },
    ]);
  });

  it("requests shutdown without waiting for it", async () => {
    const { handlers, shutdown } = build();
    expect(await handlers["daemon.shutdown"]({})).toEqual({ ok: true });
    expect(shutdown).toHaveBeenCalledTimes(1);
  });
});

describe("error mapping over the socket", () => {
  let daemon: TestDaemon | undefined;
  let client: DaemonClient | undefined;
  afterEach(async () => {
    client?.close();
    await daemon?.stop();
    daemon = undefined;
    client = undefined;
  });

  async function callWith(error: Error): Promise<DaemonCallError> {
    daemon = await startTestDaemon({ services: { recall: () => Promise.reject(error) } });
    client = await connectDaemon({ socketPath: daemon.socketPath, token: daemon.token });
    const thrown = await client.call("memory.recall", { ctx: { agent: "cli" }, query: "q" }).catch((e: unknown) => e);
    expect(thrown).toBeInstanceOf(DaemonCallError);
    return thrown as DaemonCallError;
  }

  it.each([
    ["invalid_input", new InvalidInputError("tags.0", "bad tag"), JsonRpcCode.invalidParams],
    ["not_found", new NotFoundError(ID), JsonRpcCode.notFound],
    ["conflict", new ConflictError(), JsonRpcCode.conflict],
    ["writes_blocked", new WritesBlockedError(new ClockAheadError(5)), JsonRpcCode.refused],
  ])("maps AppError %s to its JSON-RPC code", async (_name, error, code) => {
    expect((await callWith(error)).code).toBe(code);
  });

  it("maps NoRepositoryScopeError to -32004 with the issue's message", async () => {
    const error = await callWith(new NoRepositoryScopeError());
    expect(error.code).toBe(JsonRpcCode.refused);
    expect(error.message).toContain("no repository scope");
  });

  it("answers an unexpected error with a generic -32603 that leaks nothing", async () => {
    const error = await callWith(new Error("secret memory text in the message"));
    expect(error.code).toBe(JsonRpcCode.internalError);
    expect(error.message).not.toContain("secret");
  });

  it("rejects source 'extracted' at the socket", async () => {
    daemon = await startTestDaemon();
    client = await connectDaemon({ socketPath: daemon.socketPath, token: daemon.token });
    const params = { ctx: { agent: "cli" }, text: "x", source: "extracted" } as unknown as Parameters<DaemonClient["call"]>[1];
    const error = await client.call("memory.remember", params as never).catch((e: unknown) => e);
    expect((error as DaemonCallError).code).toBe(JsonRpcCode.invalidParams);
  });

  it("passes each sync method to the daemon's sync, with its flag", async () => {
    const called: string[] = [];
    const handlers = buildMethodHandlers({
      services: {} as MemoryService,
      embedWorker: { kick: () => undefined },
      sync: spySync(called),
      status: () => Promise.reject(new Error("not used")),
      viewerLaunch: () => Promise.reject(new Error("not used")),
      requestShutdown: () => undefined,
    });
    await handlers["sync.push"]({});
    await handlers["sync.pull"]({});
    await handlers["sync.pull"]({ dryRun: true });
    await handlers["sync.run"]({});
    await handlers["sync.run"]({ resync: true });
    expect(await handlers["sync.register"]({})).toEqual({ result: "registered" });
    await expect(handlers["sync.status"]({})).rejects.toThrow();
    expect(await handlers["sync.forksSeen"]({ ids: ["0194f7c2-0000-7000-8000-00000000000a"] })).toEqual({ ok: true });
    expect(await handlers["sync.ignoredSeen"]({ ids: ["0194f7c2-0000-7000-8000-00000000000b"] })).toEqual({ ok: true });
    expect(called).toEqual(["push", "pull", "preview", "run", "resync", "register", "status", "seen 1", "ignored 1"]);
  });
});
