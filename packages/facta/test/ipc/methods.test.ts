import { describe, expect, it } from "vitest";
import {
  AuthenticateParamsSchema,
  AuthenticateResultSchema,
  ClientContextSchema,
  HelloParamsSchema,
  HelloResultSchema,
  METHODS,
  type MethodName,
} from "../../src/ipc/methods.ts";

const ctx = { agent: "claude-code", cwd: "/work/widgets", sessionId: "s-1" };
const id = "0197f6a2-4b3c-7d5e-8f6a-1b2c3d4e5f60";
const nonce = "n".repeat(43);

const EXAMPLES: Record<MethodName, { params: unknown; result: unknown }> = {
  "memory.remember": {
    params: { ctx, text: "Use pnpm in this repo", scope: "repo", kind: "convention", tags: ["pnpm"], source: "agent" },
    result: {
      id,
      action: "created",
      revisedId: null,
      scope: "repo:acme/widgets",
      related: [id],
      similar: [{ id, text: "Use pnpm for installs" }],
      redactions: [{ kind: "aws-access-key", count: 1 }],
      warnings: ["dedup_skipped"],
    },
  },
  "memory.recall": {
    params: { ctx, query: "package manager", limit: 5, scope: "all" },
    result: {
      memories: [
        { id, scope: "repo:acme/widgets", kind: "convention", tags: ["pnpm"], text: "Use pnpm in this repo", pinned: false, score: 0.42 },
      ],
      warnings: ["keyword_only"],
    },
  },
  "memory.update": {
    params: { ctx, id, text: "Use pnpm 10 in this repo", kind: "convention", tags: [] },
    result: { id, revisedId: id, redactions: [], warnings: [] },
  },
  "memory.forget": { params: { ctx, id }, result: { status: "forgotten", versions: [id] } },
  "memory.pin": { params: { ctx, id, pinned: true }, result: { changed: true } },
  "memory.context": { params: { ctx }, result: { text: "Facta memories\n- Use pnpm", includedIds: [id], warnings: [] } },
  "memory.history": {
    params: { ctx, id },
    result: {
      versions: [
        {
          id,
          deviceId: "d".repeat(43),
          hlc: "0000000a0-0000",
          createdAt: 1765792800000,
          status: "live",
          trimmedBy: null,
          forgottenBy: null,
          text: "Use pnpm in this repo",
          origin: { agent: "claude-code", sessionId: "s-1" },
        },
      ],
      events: [{ opId: id, type: "remember/v1", deviceId: "d".repeat(43), hlc: "0000000a0-0000" }],
    },
  },
  "daemon.status": {
    params: {},
    result: {
      pid: 4242,
      daemonVersion: "0.1.0",
      protocolVersion: "1.0",
      httpPort: null,
      startedAt: "2026-12-15T10:00:00.000Z",
      embedBacklog: 3,
      deviceId: "d".repeat(43),
      memories: { total: 3, byScope: [{ scope: "global", count: 1 }, { scope: "repo:acme/widgets", count: 2 }] },
    },
  },
  "viewer.launchCode": {
    params: {},
    result: { url: `http://127.0.0.1:4711/viewer#code=${"a".repeat(43)}`, expiresAt: "2026-12-15T10:01:00.000Z" },
  },
  "sync.addDevice": {
    params: { key: "device-key", kemPublicKey: "kem-key", name: "desktop" },
    result: { opId: "01900000-0000-7000-8000-000000000000" },
  },
  "sync.removeDevice": { params: { deviceId: "device-key" }, result: { notSent: null } },
  "sync.push": { params: {}, result: { pushed: 3, pulled: 0, held: 1, rejected: 0, conflicts: 0 } },
  "sync.pull": {
    params: { dryRun: true },
    result: {
      pushed: 0,
      pulled: 1,
      held: 0,
      rejected: 0,
      conflicts: 0,
      preview: [{ deviceId: "d".repeat(43), opType: "remember/v1", scope: "global", excerpt: "Use pnpm", hlc: "0000000a0-0000" }],
      previewOmitted: 0,
    },
  },
  "sync.run": { params: {}, result: { pushed: 3, pulled: 12, held: 1, rejected: 0, conflicts: 0 } },
  "sync.register": { params: {}, result: { result: "registered" } },
  "sync.forksSeen": { params: { ids: ["0194f7c2-0000-7000-8000-00000000000a"] }, result: { ok: true } },
  "sync.ignoredSeen": { params: { ids: ["0194f7c2-0000-7000-8000-00000000000a"] }, result: { ok: true } },
  "sync.status": {
    params: {},
    result: {
      sync: {
        mode: "off",
        relayUrl: null,
        state: "off",
        lastPushAt: null,
        lastPullAt: null,
        nextAttemptAt: null,
        lastError: null,
        frontier: {},
        outbound: { count: 0, items: [] },
        inbound: { awaitingBody: 0 },
        held: [],
        rejected: [],
        forks: [],
        droppedVersions: [],
        indexingBacklog: 0,
        retention: { lastPruneAt: null, pruneWaitsForPull: false, queuedRelayDeletes: 0, contentGone: [], lostStructures: [], totals: { contentGone: 0, lostStructures: 0 } },
        ignoredAfterResync: [],
        snapshot: { lastSeenId: null, lastProducedAt: null, lastBootstrapAt: null, lastRejection: null, lastRejectedAt: null, lastProduceError: null },
        totals: { held: 0, rejected: 0, forks: 0, droppedVersions: 0, ignoredAfterResync: 0 },
      },
      heads: { count: 0, digest: "0".repeat(64) },
    },
  },
  "daemon.shutdown": { params: {}, result: { ok: true } },
};

describe("METHODS table", () => {
  it("has one entry per documented method", () => {
    expect(Object.keys(METHODS).sort()).toEqual(Object.keys(EXAMPLES).sort());
  });

  it.each(Object.keys(EXAMPLES) as MethodName[])("%s parses its example params and result", (name) => {
    const example = EXAMPLES[name];
    expect(METHODS[name].params.safeParse(example.params).success).toBe(true);
    expect(METHODS[name].result.safeParse(example.result).success).toBe(true);
  });

  it("rejects params with unknown keys", () => {
    expect(METHODS["memory.forget"].params.safeParse({ ctx, id, extra: 1 }).success).toBe(false);
  });

  it("does not accept source 'extracted' over the socket", () => {
    const params = { ctx, text: "x", source: "extracted" };
    expect(METHODS["memory.remember"].params.safeParse(params).success).toBe(false);
    expect(METHODS["memory.update"].params.safeParse({ ctx, id, text: "x", source: "extracted" }).success).toBe(false);
  });

  it("enforces the wire limits on remember and recall", () => {
    const remember = METHODS["memory.remember"].params;
    expect(remember.safeParse({ ctx, text: "" }).success).toBe(false);
    expect(remember.safeParse({ ctx, text: "x".repeat(4001) }).success).toBe(false);
    expect(remember.safeParse({ ctx, text: "x", tags: Array.from({ length: 33 }, () => "a") }).success).toBe(false);
    expect(remember.safeParse({ ctx, text: "x", tags: [""] }).success).toBe(false);
    const recall = METHODS["memory.recall"].params;
    expect(recall.safeParse({ ctx, query: "q", limit: 21 }).success).toBe(false);
    expect(recall.safeParse({ ctx, query: "q", limit: 0 }).success).toBe(false);
    expect(recall.safeParse({ ctx, query: "q".repeat(2001) }).success).toBe(false);
  });

  it("needs the memory counts in daemon.status, with a scope and a positive count each", () => {
    const { result } = EXAMPLES["daemon.status"];
    const schema = METHODS["daemon.status"].result;
    const { memories: _memories, ...older } = result as Record<string, unknown>;
    expect(schema.safeParse(older).success).toBe(false);
    for (const byScope of [[{ scope: "nope", count: 1 }], [{ scope: "global", count: 0 }]]) {
      expect(schema.safeParse({ ...(result as object), memories: { total: 1, byScope } }).success).toBe(false);
    }
  });

  it("takes an optional create token of 1 to 1024 characters with sync.register", () => {
    const { params } = METHODS["sync.register"];
    expect(params.safeParse({ createToken: "x" }).success).toBe(true);
    expect(params.safeParse({ createToken: "x".repeat(1024) }).success).toBe(true);
    for (const bad of [{ createToken: "" }, { createToken: "x".repeat(1025) }, { createToken: 1 }, { token: "x" }]) {
      expect(params.safeParse(bad).success).toBe(false);
    }
  });

  it("requires a memory id that is a UUIDv7", () => {
    expect(METHODS["memory.forget"].params.safeParse({ ctx, id: "nope" }).success).toBe(false);
  });
});

describe("ClientContextSchema", () => {
  it("matches the services' call context", () => {
    expect(ClientContextSchema.safeParse({ agent: "Bad Agent" }).success).toBe(false);
    expect(ClientContextSchema.safeParse({ agent: "cli", sessionId: "" }).success).toBe(false);
    expect(ClientContextSchema.safeParse({ agent: "cli", sessionId: "s".repeat(129) }).success).toBe(false);
    expect(ClientContextSchema.safeParse({ agent: "cli", cwd: "" }).success).toBe(false);
    expect(ClientContextSchema.safeParse({ agent: "cli" }).success).toBe(true);
  });
});

describe("handshake schemas", () => {
  it("parse the hello and authenticate messages", () => {
    expect(
      HelloParamsSchema.safeParse({ protocolVersion: "1.0", client: { name: "facta-mcp", version: "0.1.0" }, clientNonce: nonce }).success,
    ).toBe(true);
    expect(HelloParamsSchema.safeParse({ protocolVersion: "1.0", client: { name: "x", version: "1" }, clientNonce: "short" }).success).toBe(false);
    expect(
      HelloResultSchema.safeParse({ protocolVersion: "1.0", daemonVersion: "0.1.0", serverNonce: nonce, serverProof: nonce }).success,
    ).toBe(true);
    expect(AuthenticateParamsSchema.safeParse({ clientProof: nonce }).success).toBe(true);
    expect(AuthenticateResultSchema.safeParse({ ok: true }).success).toBe(true);
  });
});

describe("the extraction block of daemon.status", () => {
  const schema = METHODS["daemon.status"].result;
  const base = EXAMPLES["daemon.status"].result;
  const extraction = {
    enabled: true, provider: "ollama", model: "made-up:7b", apiKeyPresent: false,
    queued: 1, running: 0, failed: 0, doneLast30Days: 2, lastErrorCode: null,
  };

  it("is optional and strict: no key or transcript field can ride along", () => {
    expect(schema.safeParse(base).success).toBe(true);
    expect(schema.safeParse({ ...(base as object), extraction }).success).toBe(true);
    expect(schema.safeParse({ ...(base as object), extraction: { ...extraction, apiKey: "made-up" } }).success).toBe(false);
  });
});
