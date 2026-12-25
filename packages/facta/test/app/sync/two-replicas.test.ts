import { describe, expect, it } from "vitest";
import { createMemoryStore } from "../../../src/adapters/memory/index.ts";
import { buildOp } from "../../../src/app/build-op.ts";
import { commitOps } from "../../../src/app/commit.ts";
import { createSyncService } from "../../../src/app/sync/index.ts";
import { TransportError, type Transport, type TransportErrorKind } from "../../../src/core/ports/index.ts";
import { remember, testDeviceId } from "../../support/ops.ts";
import { enroll, heads, SCOPE, startGroup } from "./replica.ts";
import { twoReplicaScenario } from "./scenario.ts";
import { handMade, held, MARKER, offline, OP, rejected, write, useWorld } from "./world.ts";

describe("sync between two replicas", () => {
  const world = useWorld();

  it("registers, pushes what was written before sync, and converges both ways", async () => {
    await twoReplicaScenario(await world.replica(), await world.replica(), MARKER);
  });

  it("seals each op once: a second push sends nothing and keeps the envelope", async () => {
    const { a } = await world.pair();
    const id = await write(a);
    await a.sync.push();
    const envelope = await a.store.sync.envelope(id);
    expect(await a.sync.push()).toEqual({ pushed: 0, conflicts: 0 });
    expect(await a.store.sync.envelope(id)).toEqual(envelope);
    expect(envelope?.contentCiphertext).toBeNull();
  });

  it("runs two pushes asked for at once one after the other, sealing and sending once", async () => {
    const { a } = await world.pair();
    await write(a);
    let batches = 0;
    const counting: Transport = {
      ...a.transport,
      pushHeaders: (headers) => ((batches += 1), a.transport.pushHeaders(headers)),
    };
    const sync = a.restart(counting);
    expect(await Promise.all([sync.push(), sync.push()])).toEqual([
      { pushed: 1, conflicts: 0 },
      { pushed: 0, conflicts: 0 },
    ]);
    expect(batches).toBe(1);
  });

  it("persists the envelope before any network call", async () => {
    const { a } = await world.pair();
    const id = await write(a);
    world.relay().failNext("pushHeaders", offline());
    await expect(a.sync.push()).rejects.toThrow("made up outage");
    const [entry] = await a.store.sync.outbox(a.deviceId, 10);
    expect([entry?.opId, entry?.state]).toEqual([id, "sealed"]);
    expect(entry?.envelope?.contentCiphertext).not.toBeNull();
  });

  it("resumes after a crash between the header push and the body upload", async () => {
    const { a, b } = await world.pair();
    const id = await write(a);
    world.relay().failNext("putBody", offline());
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
    const { a, b } = await world.pair();
    await handMade(a, OP, parts, { ...extra, ...("signerKey" in extra ? { signerKey: a.deviceId } : {}) });
    expect(await b.sync.pull()).toMatchObject({ applied: 0, rejected: 1 });
    expect(await rejected(b)).toEqual([[OP, why]]);
  });

  it("uploads nothing until the headers are on the relay", async () => {
    const { a } = await world.pair();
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
    const { a, b } = await world.pair();
    const id = await write(a);
    world.relay().failNext("putBody", new TransportError("not-found", "made up loss"));
    expect(await a.sync.push()).toEqual({ pushed: 0, conflicts: 0 });
    expect((await a.store.sync.outbox(a.deviceId, 1))[0]?.state).toBe("sealed");
    expect(await a.sync.push()).toEqual({ pushed: 1, conflicts: 0 });
    await b.sync.pull();
    expect((await heads(b)).map((h) => h.id)).toEqual([id]);
  });

  it("pushes more than one batch of ops in one call", async () => {
    const { a } = await world.pair();
    const device = { deviceId: a.deviceId, syncGroupId: a.syncGroupId() };
    const setting = { type: "group-setting/v1", key: "history", value: "keep" } as const;
    const ops = Array.from({ length: 205 }, () => buildOp({ clock: a.clock, device }, setting, null));
    await commitOps(a.store, ops);
    expect(await a.sync.push()).toEqual({ pushed: 205, conflicts: 0 });
    expect(await a.store.sync.outboxCount(a.deviceId)).toBe(0);
  });

  it("keeps what it got when the relay fails in the middle of a page", async () => {
    const { a, b } = await world.pair();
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
    const { a, b } = await world.pair();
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
    const a = await world.replica();
    await startGroup(a);
    world.relay().failNext("putBody", offline());
    await expect(a.sync.registerGroup()).rejects.toThrow("made up outage");
    expect(a.crypto.pendingBootstrap()).not.toBeNull();
    expect(await a.sync.push()).toEqual({ pushed: 0, conflicts: 0 }); // nothing before registration ends
    expect(await a.restart().registerGroup()).toBe("registered");
    expect(a.crypto.pendingBootstrap()).toBeNull();
    const b = await world.replica();
    await enroll(a, b);
    expect(await b.sync.pull()).toMatchObject({ rejected: 0, held: 0 });
  });

  it("stops and records a conflict, and never retries it", async () => {
    const { a } = await world.pair();
    const id = await write(a);
    const taken = { ...remember({}, { opId: id }) };
    await handMade(a, taken.opId, { structure: taken.structure, content: taken.content });
    expect(await a.sync.push()).toEqual({ pushed: 0, conflicts: 1 });
    expect(await rejected(a)).toEqual([[id, "conflict"]]);
    expect(await a.sync.push()).toEqual({ pushed: 0, conflicts: 0 });
  });

  it("still pushes new ops after a full batch of conflicts", async () => {
    const { a } = await world.pair();
    const device = { deviceId: a.deviceId, syncGroupId: a.syncGroupId() };
    const setting = { type: "group-setting/v1", key: "history", value: "keep" } as const;
    const stuck = Array.from({ length: 100 }, () => buildOp({ clock: a.clock, device }, setting, null));
    await commitOps(a.store, stuck);
    await a.store.transact((tx) => tx.sync.setPushState(stuck.map((op) => op.opId), "conflict"));
    const id = await write(a);
    expect(await a.sync.push()).toEqual({ pushed: 1, conflicts: 0 });
    expect((await a.store.ops.header(id))?.opId).toBe(id);
    expect(await a.store.sync.outboxCount(a.deviceId)).toBe(0);
  });

  it("never pushes back its own ops that it got from the relay", async () => {
    const { a } = await world.pair();
    await write(a);
    await a.sync.syncOnce(); // the wrap of the epoch for B is on the relay too
    const restored = createMemoryStore(); // this device's database, lost and pulled again
    const sync = createSyncService({ ...a.deps(), store: restored });
    expect(await sync.pull()).toMatchObject({ rejected: 0, held: 0 });
    expect(await restored.sync.outbox(a.deviceId, 10)).toEqual([]);
  });

  it("reports nothing to do on a device that has no sync group", async () => {
    const a = await world.replica();
    await write(a);
    expect(await a.sync.syncOnce()).toMatchObject({ pushed: 0, applied: 0 });
    expect(await a.store.sync.envelope((await a.store.sync.outbox(a.deviceId, 1))[0]!.opId)).toBeUndefined();
  });

  /** A has an op for B, B has one the relay refuses in `method`. */
  async function refusing(method: "pushHeaders" | "putBody", kind: TransportErrorKind) {
    const { a, b } = await world.pair();
    const theirs = await write(a, "from the other device");
    await a.sync.push();
    const mine = await write(b, "refused by the relay");
    let pulls = 0;
    const transport: Transport = {
      ...b.transport,
      [method]: () => Promise.reject(new TransportError(kind, `made up ${kind}`)),
      pullHeaders: (since, limit) => ((pulls += 1), b.transport.pullHeaders(since, limit)),
    };
    return { b, sync: b.restart(transport), theirs, mine, pulls: () => pulls };
  }

  it.each([
    ["pushHeaders", "over-quota"],
    ["putBody", "payload-too-large"],
    ["pushHeaders", "out-of-order"],
    ["putBody", "hash-mismatch"],
    ["putBody", "conflict"],
  ] as const)("still receives when %s is refused with %s, and reports it every time", async (method, kind) => {
    const { b, sync, theirs, mine } = await refusing(method, kind);
    for (let cycle = 0; cycle < 3; cycle += 1) await expect(sync.syncOnce()).rejects.toMatchObject({ kind });
    expect((await heads(b)).map((h) => h.id).sort()).toEqual([theirs, mine].sort());
    expect(await b.store.sync.outboxCount(b.deviceId)).toBe(1);
  });

  it.each(["offline", "unauthorized", "rate-limited"] as const)("ends the cycle when the push fails as %s", async (kind) => {
    const { sync, pulls } = await refusing("pushHeaders", kind);
    await expect(sync.syncOnce()).rejects.toMatchObject({ kind });
    expect(pulls()).toBe(0);
  });

  it("reports the pull's failure when the pull fails after a refused push", async () => {
    const { a, b } = await world.pair();
    await write(b);
    world.relay().failNext("pushHeaders", new TransportError("over-quota", "made up quota"));
    world.relay().failNext("pullHeaders", new TransportError("rate-limited", "made up limit"));
    await expect(b.sync.syncOnce()).rejects.toMatchObject({ kind: "rate-limited" });
    expect(await heads(a)).toEqual([]);
  });

  it("syncs group settings, not only memories", async () => {
    const { a, b } = await world.pair();
    const device = { deviceId: a.deviceId, syncGroupId: a.syncGroupId() };
    const setting = { type: "group-setting/v1", key: "history", value: "trim" } as const;
    await commitOps(a.store, [buildOp({ clock: a.clock, device }, setting, null)]);
    await a.sync.push();
    await b.sync.pull();
    expect(await b.store.settings.historyRetention()).toBe("trim");
  });
});
