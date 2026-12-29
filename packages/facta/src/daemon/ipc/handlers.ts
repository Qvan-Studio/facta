import type { CallContext, MemoryService } from "../../app/index.ts";
import type { MemoryScope } from "../../core/op/types.ts";
import type { DaemonSync } from "../sync.ts";
import type { ClientContext, MethodName, MethodParams, MethodResult } from "../../ipc/methods.ts";
import { asScope, recallScopes, resolveRequestScopes, writeScope } from "../scope-context.ts";

/*
 * The socket methods: parse happened already (the server validates params with METHODS), so each
 * handler resolves the scope context, calls exactly one service and shapes the result. Errors
 * are thrown as they are; the server maps them with `toRpcError`. No domain logic lives here.
 */

export type MethodHandlers = {
  [M in MethodName]: (params: MethodParams<M>) => Promise<MethodResult<M>>;
};

export interface HandlerContext {
  readonly services: MemoryService;
  /** Wakes the embed worker; called after every successful write. */
  readonly embedWorker: { kick(): void };
  readonly status: () => Promise<MethodResult<"daemon.status">>;
  /** A new single-use viewer URL. */
  readonly viewerLaunch: () => Promise<MethodResult<"viewer.launchCode">>;
  readonly sync: Omit<DaemonSync, "start" | "stop" | "notifyLocalWrite" | "openLogGate">;
  /** Starts the shutdown and returns at once, so `daemon.shutdown` can answer first. */
  readonly requestShutdown: () => void;
}

/** The services' CallContext is strict: `cwd` is the daemon's business and is stripped here. */
function callContext(ctx: ClientContext): CallContext {
  return ctx.sessionId === undefined ? { agent: ctx.agent } : { agent: ctx.agent, sessionId: ctx.sessionId };
}

/** Service results hold fresh arrays typed `readonly`; the wire types are plain. A type-only cast. */
type Thawed<T> = { -readonly [K in keyof T]: Thawed<T[K]> };
function thaw<T>(value: T): Thawed<T> {
  return value as Thawed<T>;
}

type WriteHandlers = Pick<MethodHandlers, "memory.remember" | "memory.update" | "memory.forget" | "memory.pin">;
type ReadHandlers = Pick<MethodHandlers, "memory.recall" | "memory.context" | "memory.history">;

/** Writes kick the embed worker after the service succeeded; a throw skips the kick. */
function writeHandlers({ services, embedWorker }: HandlerContext): WriteHandlers {
  const written = async <T>(work: Promise<T>): Promise<T> => {
    const result = await work;
    embedWorker.kick();
    return result;
  };
  return {
    async "memory.remember"(p) {
      const scopes = await resolveRequestScopes(p.ctx.cwd);
      const scope = writeScope(p.scope, scopes);
      const result = await written(
        services.remember(callContext(p.ctx), {
          text: p.text,
          scope,
          ...(p.kind === undefined ? {} : { kind: p.kind }),
          ...(p.tags === undefined ? {} : { tags: p.tags }),
          source: p.source ?? "agent",
        }),
      );
      return { ...thaw(result), scope };
    },
    async "memory.update"(p) {
      return thaw(
        await written(
          services.update(callContext(p.ctx), {
            id: p.id,
            text: p.text,
            ...(p.kind === undefined ? {} : { kind: p.kind }),
            ...(p.tags === undefined ? {} : { tags: p.tags }),
            source: p.source ?? "agent",
          }),
        ),
      );
    },
    async "memory.forget"(p) {
      return thaw(await written(services.forget(callContext(p.ctx), { id: p.id })));
    },
    async "memory.pin"(p) {
      return written(services.pin(callContext(p.ctx), { id: p.id, value: p.pinned }));
    },
  };
}

function readHandlers({ services }: HandlerContext): ReadHandlers {
  return {
    async "memory.recall"(p) {
      const scopes = await resolveRequestScopes(p.ctx.cwd);
      const explicit = recallScopes(p.scope, scopes);
      const result = await services.recall(callContext(p.ctx), {
        query: p.query,
        currentScope: asScope(scopes.currentScope),
        ...(explicit === undefined ? {} : { scopes: explicit }),
        ...(p.limit === undefined ? {} : { limit: p.limit }),
      });
      return thaw(result);
    },
    async "memory.context"(p) {
      const scopes = await resolveRequestScopes(p.ctx.cwd);
      return thaw(await services.context(callContext(p.ctx), { currentScope: asScope(scopes.currentScope) }));
    },
    async "memory.history"(p) {
      return thaw(await services.history(callContext(p.ctx), { id: p.id }));
    },
  };
}

type SyncMethod =
  | "sync.addDevice"
  | "sync.removeDevice"
  | "sync.push"
  | "sync.pull"
  | "sync.run"
  | "sync.register"
  | "sync.status"
  | "sync.forksSeen"
  | "sync.ignoredSeen";
type SyncHandlers = Pick<MethodHandlers, SyncMethod>;

function syncHandlers({ sync }: HandlerContext): SyncHandlers {
  return {
    async "sync.addDevice"(p) {
      return { opId: await sync.addDevice(p) };
    },
    async "sync.removeDevice"(p) {
      const { notSent } = await sync.removeDevice(p.deviceId);
      return { notSent };
    },
    "sync.push": () => sync.push(),
    "sync.pull": (p) => sync.pull(p.dryRun === true),
    "sync.run": (p) => sync.run(p.resync === true),
    async "sync.register"(p) {
      return { result: await sync.register(p) };
    },
    "sync.status": () => sync.status(),
    async "sync.forksSeen"(p) {
      await sync.forksSeen(p.ids);
      return { ok: true };
    },
    async "sync.ignoredSeen"(p) {
      await sync.ignoredSeen(p.ids);
      return { ok: true };
    },
  };
}

export function buildMethodHandlers(ctx: HandlerContext): MethodHandlers {
  return {
    ...writeHandlers(ctx),
    ...readHandlers(ctx),
    ...syncHandlers(ctx),
    "viewer.launchCode": () => ctx.viewerLaunch(),
    "daemon.status": () => ctx.status(),
    "daemon.shutdown"() {
      ctx.requestShutdown();
      return Promise.resolve({ ok: true });
    },
  };
}
