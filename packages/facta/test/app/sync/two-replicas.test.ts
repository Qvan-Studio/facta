import { headerSigningInput, type OpHeader, type UnsignedOpHeader } from "@qvan-studio/facta-protocol";
import { beforeEach, describe, expect, it } from "vitest";
import { createMemoryStore } from "../../../src/adapters/memory/index.ts";
import { createMemoryRelay, type MemoryRelay } from "../../../src/adapters/transport-memory/index.ts";
import { buildOp } from "../../../src/app/build-op.ts";
import { commitOps } from "../../../src/app/commit.ts";
import { createSyncService } from "../../../src/app/sync/index.ts";
import { TransportError, type Transport } from "../../../src/core/ports/index.ts";
import { makeKey } from "../../contract/transport-world.ts";
import { hlcAt, remember, revise, testDeviceId } from "../../support/ops.ts";
import { useTempDirs } from "../../support/temp-dir.ts";
import { CTX, enroll, heads, makeReplica, SCOPE, START, startGroup, type Replica } from "./replica.ts";
import { twoReplicaScenario } from "./scenario.ts";

const TEN_MINUTES = 600_000;
const MARKER = "zebra-marker";

const offline = (): TransportError => new TransportError("offline", "made up outage");
const text = (value: unknown): Uint8Array => new TextEncoder().encode(JSON.stringify(value));

describe("sync between two replicas", () => {
  const tempDir = useTempDirs();
  let relay: MemoryRelay;
  let replicas: Replica[];

  const replica = async (startMs = START): Promise<Replica> => {
    const made = await makeReplica(await tempDir(), (client) => relay.transportFor(client), startMs);
    replicas.push(made);
    return made;
  };
  /** A registered and pushed, B enrolled and caught up. */
  const pair = async (): Promise<{ a: Replica; b: Replica }> => {
    const [a, b] = [await replica(), await replica()];
    await startGroup(a);
    await a.sync.registerGroup();
    await enroll(a, b);
    await b.sync.pull();
    return { a, b };
  };
  const write = async (from: Replica, what = `Use pnpm ${MARKER}`) =>
    (await from.memory.remember(CTX, { text: what, scope: SCOPE, source: "manual" })).id;
  const held = async (on: Replica) =>
    (await on.store.sync.pending()).map((entry) => [entry.opId, entry.reason.kind]);
  const rejected = async (on: Replica) => (await on.store.sync.rejected(20)).map((e) => [e.opId, e.why]);

  /** A header A signs over hand-made parts, pushed straight to the relay with its bodies. */
  async function handMade(
    a: Replica,
    opId: string,
    parts: { structure: unknown; content?: unknown },
    extra: Partial<UnsignedOpHeader> = {},
  ): Promise<OpHeader> {
    const structure = a.crypto.seal({ opId, part: "structure", plaintext: text(parts.structure) });
    const content = a.crypto.seal({ opId, part: "content", plaintext: text(parts.content ?? null) });
    const header = a.crypto.signHeader({
      v: 1,
      opId,
      hlc: hlcAt(START + 60_000),
      deviceId: a.deviceId,
      syncGroupId: a.syncGroupId(),
      structureHash: a.crypto.hash(structure),
      contentHash: a.crypto.hash(content),
      ...extra,
    });
    await a.transport.pushHeaders([header]);
    await a.transport.putBody(opId, "structure", structure);
    await a.transport.putBody(opId, "content", content);
    return header;
  }
  const OP = "0194f7c2-0000-7000-8000-00000000000a";

  beforeEach(() => {
    relay = createMemoryRelay();
    replicas = [];
  });

  it("registers, pushes what was written before sync, and converges both ways", async () => {
    await twoReplicaScenario(await replica(), await replica(), MARKER);
    for (const each of replicas) expect(JSON.stringify(each.logs)).not.toMatch(/zebra|acme/);
  });

  it("seals each op once: a second push sends nothing and keeps the envelope", async () => {
    const { a } = await pair();
    const id = await write(a);
    await a.sync.push();
    const envelope = await a.store.sync.envelope(id);
    expect(await a.sync.push()).toEqual({ pushed: 0, conflicts: 0 });
    expect(await a.store.sync.envelope(id)).toEqual(envelope);
    expect(envelope?.contentCiphertext).toBeNull();
  });

  it("persists the envelope before any network call", async () => {
    const { a } = await pair();
    const id = await write(a);
    relay.failNext("pushHeaders", offline());
    await expect(a.sync.push()).rejects.toThrow("made up outage");
    const [entry] = await a.store.sync.outbox(a.deviceId, 10);
    expect([entry?.opId, entry?.state]).toEqual([id, "sealed"]);
    expect(entry?.envelope?.contentCiphertext).not.toBeNull();
  });

  it("resumes after a crash between the header push and the body upload", async () => {
    const { a, b } = await pair();
    const id = await write(a);
    relay.failNext("putBody", offline());
    await expect(a.sync.push()).rejects.toThrow("made up outage");
    const before = (await a.store.sync.envelope(id))!;

    expect(await b.sync.pull()).toMatchObject({ applied: 0, held: 1 });
    expect(await held(b)).toEqual([[id, "awaiting-body"]]);

    expect(await a.restart().push()).toEqual({ pushed: 1, conflicts: 0 });
    expect((await a.store.sync.envelope(id))?.header).toEqual(before.header);
    for (const [part, bytes] of [["structure", before.structureCiphertext], ["content", before.contentCiphertext!]] as const) {
      const stored = await b.transport.getBody(id, part);
      expect(stored.kind === "ok" && Buffer.from(stored.bytes).equals(Buffer.from(bytes))).toBe(true);
    }
    expect((await b.sync.pull()).released).toBe(1);
    expect(await heads(b)).toEqual(await heads(a));
    expect(await held(b)).toEqual([]);
  });

  it("rejects a tampered header for good and still moves the frontier past it", async () => {
    const { a, b } = await pair();
    const id = await write(a);
    await a.sync.push();
    relay.tamperHeader(id, { contentHash: "A".repeat(43) });
    expect(await b.sync.pull()).toMatchObject({ applied: 0, rejected: 1 });
    expect(await rejected(b)).toEqual([[id, "bad-signature"]]);
    expect(await heads(b)).toEqual([]);
    expect(await held(b)).toEqual([]);
    expect((await b.store.sync.pullFrontier())[a.deviceId]).toBe((await a.store.ops.header(id))!.hlc);
    expect(await b.sync.pull()).toMatchObject({ applied: 0, rejected: 0 });
  });

  it("does not let an unsigned far-future header move the frontier", async () => {
    const { a, b } = await pair();
    const id = await write(a);
    await a.sync.push();
    const before = await b.store.sync.pullFrontier();
    relay.tamperHeader(id, { hlc: hlcAt(START + 365 * 86_400_000) });
    expect(await b.sync.pull()).toMatchObject({ rejected: 1 });
    expect(await b.store.sync.pullFrontier()).toEqual(before);
  });

  it("holds an op from a device whose clock is ahead without moving the local clock", async () => {
    const { a, b } = await pair();
    const c = await replica(START + TEN_MINUTES);
    await enroll(a, c);
    await c.sync.pull();
    const id = await write(c);
    await c.sync.push();

    await b.sync.pull(); // learns of C
    const before = b.clock.last();
    expect(before.wallMs).toBeLessThan(START + TEN_MINUTES); // nothing of C's was observed
    expect((await held(b)).filter(([opId]) => opId === id)).toEqual([[id, "clock-ahead"]]);
    await b.sync.pull();
    expect(b.clock.last()).toEqual(before);
    expect(await heads(b)).toEqual([]);

    b.clock.advance(TEN_MINUTES);
    expect((await b.sync.pull()).released).toBe(1);
    expect((await heads(b)).map((h) => h.id)).toEqual([id]);
    expect(b.clock.last().wallMs).toBeGreaterThanOrEqual(START + TEN_MINUTES);
  });

  it("holds a Revise pulled before its Remember and releases it in the same cycle", async () => {
    const { a, b } = await pair();
    const c = await replica(START + 100_000);
    await enroll(a, c);
    a.clock.setWallMs(START + 50_000);
    const target = await write(a);
    await a.sync.push();
    // B's Revise sorts before the Remember it names.
    const early = revise(target, { text: "revised" }, { device: b.deviceId, at: hlcAt(START + 20_000) });
    await commitOps(b.store, [early]);
    await b.sync.push();

    const onePerPage: Transport = { ...c.transport, pullHeaders: (since) => c.transport.pullHeaders(since, 1) };
    const summary = await c.restart(onePerPage).pull();
    expect(summary).toMatchObject({ rejected: 0, released: 1 });
    expect(await held(c)).toEqual([]);
    expect((await heads(c)).map((h) => h.text)).toEqual(["revised"]);
  });

  it("keeps a newer client's op as unsupported-type", async () => {
    const { a, b } = await pair();
    await handMade(a, OP, { structure: { type: "future/v9" } });
    expect(await b.sync.pull()).toMatchObject({ held: 1, rejected: 0 });
    await b.sync.pull();
    expect(await held(b)).toEqual([[OP, "unsupported-type"]]);
  });

  it.each([
    ["a structure that does not parse", { structure: { type: "remember/v1" } }, {}, "invalid-part"],
    [
      "trust fields the structure does not have",
      { structure: { type: "pin/v1", chain: OP, value: true } },
      { trustType: "device-add" as const, subjectKey: testDeviceId("dev-x"), signerKey: "self" },
      "trust-fields",
    ],
    // The dangerous direction: a plain header whose sealed structure grants trust.
    ["a sealed device-add under a plain header", {
      structure: { type: "device-add/v1", key: testDeviceId("dev-x"), kemPublicKey: "AAAA", name: "sneaky" },
    }, {}, "trust-fields"],
  ])("rejects %s", async (_name, parts, extra, why) => {
    const { a, b } = await pair();
    await handMade(a, OP, parts, { ...extra, ...("signerKey" in extra ? { signerKey: a.deviceId } : {}) });
    expect(await b.sync.pull()).toMatchObject({ applied: 0, rejected: 1 });
    expect(await rejected(b)).toEqual([[OP, why]]);
  });

  it("rejects a part sent in the clear on anything but a key epoch", async () => {
    const { a, b } = await pair();
    const clear = (part: "structure" | "content", value: unknown) =>
      a.crypto.sealClear({ opId: OP, part, plaintext: text(value) });
    const structure = clear("structure", { type: "pin/v1", chain: OP, value: true });
    const content = clear("content", null);
    const header = a.crypto.signHeader({
      v: 1,
      opId: OP,
      hlc: hlcAt(START + 60_000),
      deviceId: a.deviceId,
      syncGroupId: a.syncGroupId(),
      structureHash: a.crypto.hash(structure),
      contentHash: a.crypto.hash(content),
    });
    await a.transport.pushHeaders([header]);
    await a.transport.putBody(OP, "structure", structure);
    await a.transport.putBody(OP, "content", content);
    expect(await b.sync.pull()).toMatchObject({ applied: 0, rejected: 1 });
    expect(await rejected(b)).toEqual([[OP, "invalid-part"]]);
  });

  it("rejects a header of another sync group", async () => {
    const { a, b } = await pair();
    const id = await write(a);
    await a.sync.push();
    relay.tamperHeader(id, { syncGroupId: "AAAAAAAAAAAAAAAAAAAAAA" });
    expect(await b.sync.pull()).toMatchObject({ applied: 0, rejected: 1 });
    expect(await rejected(b)).toEqual([[id, "wrong-group"]]);
  });

  it("releases an unknown signer's op in the cycle its DeviceAdd is applied", async () => {
    const { a, b } = await pair();
    const c = await replica(START + TEN_MINUTES);
    a.clock.advance(TEN_MINUTES); // C's DeviceAdd is ahead of B, so B holds it
    await enroll(a, c);
    await c.sync.pull();
    const id = await write(c);
    await c.sync.push();
    await b.sync.pull();
    expect((await held(b)).filter(([opId]) => opId === id)).toEqual([[id, "unknown-signer"]]);
    b.clock.advance(TEN_MINUTES);
    expect((await b.sync.pull()).released).toBe(2);
    expect((await heads(b)).map((h) => h.id)).toEqual([id]);
    expect(await held(b)).toEqual([]);
  });

  it("uploads nothing until the headers are on the relay", async () => {
    const { a } = await pair();
    await write(a);
    const calls: string[] = [];
    const spy: Transport = {
      ...a.transport,
      pushHeaders: (headers) => (calls.push("headers"), a.transport.pushHeaders(headers)),
      putBody: (opId, part, bytes) => (calls.push(part), a.transport.putBody(opId, part, bytes)),
    };
    await a.restart(spy).push();
    expect(calls).toEqual(["headers", "structure", "content"]);
  });

  it("pushes again the header the relay lost", async () => {
    const { a, b } = await pair();
    const id = await write(a);
    relay.failNext("putBody", new TransportError("not-found", "made up loss"));
    expect(await a.sync.push()).toEqual({ pushed: 0, conflicts: 0 });
    expect((await a.store.sync.outbox(a.deviceId, 1))[0]?.state).toBe("sealed");
    expect(await a.sync.push()).toEqual({ pushed: 1, conflicts: 0 });
    await b.sync.pull();
    expect((await heads(b)).map((h) => h.id)).toEqual([id]);
  });

  it("pushes more than one batch of ops in one call", async () => {
    const { a } = await pair();
    const device = { deviceId: a.deviceId, syncGroupId: a.syncGroupId() };
    const setting = { type: "group-setting/v1", key: "history", value: "keep" } as const;
    const ops = Array.from({ length: 205 }, () => buildOp({ clock: a.clock, device }, setting, null));
    await commitOps(a.store, ops);
    expect(await a.sync.push()).toEqual({ pushed: 205, conflicts: 0 });
    expect(await a.store.sync.outboxCount(a.deviceId)).toBe(0);
  });

  it("rejects a trusted device writing a trust op under another device's id", async () => {
    const { a, b } = await pair();
    const header = await handMade(a, OP, { structure: { type: "device-remove/v1", key: testDeviceId("dev-x") } }, {
      deviceId: b.deviceId,
      trustType: "device-remove",
      subjectKey: testDeviceId("dev-x"),
      signerKey: a.deviceId,
    });
    expect(header.deviceId).not.toBe(header.signerKey);
    expect(await b.sync.pull()).toMatchObject({ applied: 0, rejected: 1 });
    expect(await rejected(b)).toEqual([[OP, "trust-fields"]]);
  });

  it("holds a header from an unknown key without fetching its bodies", async () => {
    const { a, b } = await pair();
    const stranger = makeKey();
    const unsigned: UnsignedOpHeader = {
      v: 1,
      opId: OP,
      hlc: hlcAt(START + 60_000),
      deviceId: stranger.publicKey,
      syncGroupId: a.syncGroupId(),
      structureHash: "A".repeat(43),
      contentHash: "A".repeat(43),
    };
    await a.transport.pushHeaders([{ ...unsigned, signature: stranger.sign(headerSigningInput(unsigned)) }]);
    let fetched = 0;
    const counting: Transport = {
      ...b.transport,
      getBody: (opId, part) => ((fetched += 1), b.transport.getBody(opId, part)),
    };
    expect(await b.restart(counting).pull()).toMatchObject({ held: 1, rejected: 0 });
    expect(await held(b)).toEqual([[OP, "unknown-signer"]]);
    expect(fetched).toBe(0);
  });

  it.each(["structure", "content"] as const)("never applies a %s body that does not match its signed hash", async (part) => {
    const { a, b } = await pair();
    const id = await write(a);
    await a.sync.push();
    relay.tamperBody(id, part);
    await b.sync.pull();
    await b.sync.pull();
    expect(await heads(b)).toEqual([]);
    const [entry] = await b.store.sync.pending();
    expect(entry?.reason).toMatchObject({ kind: "awaiting-body", part, lastError: "hash-mismatch" });
  });

  it("applies an op without its content once the relay says it is gone", async () => {
    const { a, b } = await pair();
    const id = await write(a);
    await a.sync.push();
    await a.transport.deleteBodies([id]);
    expect(await b.sync.pull()).toMatchObject({ applied: 1, held: 0 });
    expect(await heads(b)).toEqual([expect.objectContaining({ id, text: null })]);
  });

  it("holds an op of an epoch it has no key for", async () => {
    const { a, b } = await pair();
    await a.crypto.setCurrentEpoch(await a.crypto.createEpoch());
    const id = await write(a);
    await a.sync.push();
    await b.sync.pull();
    const [entry] = await b.store.sync.pending();
    expect(entry?.reason).toEqual({ kind: "unknown-epoch", epochId: a.crypto.currentEpochId() });

    const epochId = a.crypto.currentEpochId()!;
    await b.crypto.unwrapKey(epochId, a.crypto.wrapKey(epochId, b.crypto.device().kemPublicKey));
    expect((await b.sync.pull()).released).toBe(1);
    expect((await heads(b)).map((h) => h.id)).toEqual([id]);
  });

  it("keeps what it got when the relay fails in the middle of a page", async () => {
    const { a, b } = await pair();
    const ids = [await write(a, "first one"), await write(a, "second, unrelated words")];
    await a.sync.push();
    const failing: Transport = {
      ...b.transport,
      getBody: (opId, part) => (opId === ids[1] ? Promise.reject(offline()) : b.transport.getBody(opId, part)),
    };
    await expect(b.restart(failing).pull()).rejects.toThrow("made up outage");
    expect((await heads(b)).map((h) => h.id)).toEqual([ids[0]]);
    expect((await b.store.sync.pullFrontier())[a.deviceId]).toBe((await a.store.ops.header(ids[0]!))!.hlc);
    expect(await b.sync.pull()).toMatchObject({ applied: 1 });
    expect(await heads(b)).toHaveLength(2);
  });

  it("previews a dry run without writing anything", async () => {
    const { a, b } = await pair();
    const id = await write(a);
    await a.sync.push();
    const before = { frontier: await b.store.sync.pullFrontier(), clock: b.clock.last(), committed: b.committed.count };
    const summary = await b.sync.pull({ dryRun: true });
    expect(summary.preview).toEqual([
      { deviceId: a.deviceId, opType: "remember/v1", scope: SCOPE, excerpt: `Use pnpm ${MARKER}`, hlc: (await a.store.ops.header(id))!.hlc },
    ]);
    expect(await heads(b)).toEqual([]);
    expect(await held(b)).toEqual([]);
    expect(await b.store.sync.pullFrontier()).toEqual(before.frontier);
    expect(b.clock.last()).toEqual(before.clock);
    expect(b.committed.count).toBe(before.committed);
  });

  it("finishes a registration that crashed after the group was created", async () => {
    const a = await replica();
    await startGroup(a);
    relay.failNext("putBody", offline());
    await expect(a.sync.registerGroup()).rejects.toThrow("made up outage");
    expect(a.crypto.pendingBootstrap()).not.toBeNull();
    expect(await a.sync.push()).toEqual({ pushed: 0, conflicts: 0 }); // nothing before registration ends
    expect(await a.restart().registerGroup()).toBe("registered");
    expect(a.crypto.pendingBootstrap()).toBeNull();
    const b = await replica();
    await enroll(a, b);
    expect(await b.sync.pull()).toMatchObject({ rejected: 0, held: 0 });
  });

  it("stops and records a conflict, and never retries it", async () => {
    const { a } = await pair();
    const id = await write(a);
    const taken = { ...remember({}, { opId: id }) };
    await handMade(a, taken.opId, { structure: taken.structure, content: taken.content });
    expect(await a.sync.push()).toEqual({ pushed: 0, conflicts: 1 });
    expect(await rejected(a)).toEqual([[id, "conflict"]]);
    expect(await a.sync.push()).toEqual({ pushed: 0, conflicts: 0 });
  });

  it("never pushes back its own ops that it got from the relay", async () => {
    const { a } = await pair();
    await write(a);
    await a.sync.push();
    const restored = createMemoryStore(); // this device's database, lost and pulled again
    const sync = createSyncService({ ...a.deps(), store: restored });
    expect(await sync.pull()).toMatchObject({ rejected: 0, held: 0 });
    expect(await restored.sync.outbox(a.deviceId, 10)).toEqual([]);
  });

  it("reports nothing to do on a device that has no sync group", async () => {
    const a = await replica();
    await write(a);
    expect(await a.sync.syncOnce()).toMatchObject({ pushed: 0, applied: 0 });
    expect(await a.store.sync.envelope((await a.store.sync.outbox(a.deviceId, 1))[0]!.opId)).toBeUndefined();
  });

  it("syncs group settings, not only memories", async () => {
    const { a, b } = await pair();
    const device = { deviceId: a.deviceId, syncGroupId: a.syncGroupId() };
    const setting = { type: "group-setting/v1", key: "history", value: "trim" } as const;
    await commitOps(a.store, [buildOp({ clock: a.clock, device }, setting, null)]);
    await a.sync.push();
    await b.sync.pull();
    expect(await b.store.settings.historyRetention()).toBe("trim");
  });
});
