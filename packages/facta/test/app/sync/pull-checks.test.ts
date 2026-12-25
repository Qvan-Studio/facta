import { describe, expect, it } from "vitest";
import { commitOps } from "../../../src/app/commit.ts";
import { type Transport } from "../../../src/core/ports/index.ts";
import { makeKey } from "../../contract/transport-world.ts";
import { hlcAt, revise, testDeviceId } from "../../support/ops.ts";
import { enroll, heads, START } from "./replica.ts";
import { handMade, held, offline, OP, rejected, strangerHeader, TEN_MINUTES, write, useWorld } from "./world.ts";

describe("what a pull checks, holds and rejects", () => {
  const world = useWorld();

  it("rejects a tampered header for good and still moves the frontier past it", async () => {
    const { a, b } = await world.pair();
    const id = await write(a);
    await a.sync.push();
    world.relay().tamperHeader(id, { contentHash: "A".repeat(43) });
    expect(await b.sync.pull()).toMatchObject({ applied: 0, rejected: 1 });
    expect(await rejected(b)).toEqual([[id, "bad-signature"]]);
    expect(await heads(b)).toEqual([]);
    expect(await held(b)).toEqual([]);
    expect((await b.store.sync.pullFrontier())[a.deviceId]).toBe((await a.store.ops.header(id))!.hlc);
    expect(await b.sync.pull()).toMatchObject({ applied: 0, rejected: 0 });
  });

  it("does not let an unsigned far-future header move the frontier", async () => {
    const { a, b } = await world.pair();
    const id = await write(a);
    await a.sync.push();
    const before = await b.store.sync.pullFrontier();
    world.relay().tamperHeader(id, { hlc: hlcAt(START + 365 * 86_400_000) });
    expect(await b.sync.pull()).toMatchObject({ rejected: 1 });
    expect(await b.store.sync.pullFrontier()).toEqual(before);
  });

  it("holds an op from a device whose clock is ahead without moving the local clock", async () => {
    const { a, b } = await world.pair();
    const c = await world.replica(START + TEN_MINUTES);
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
    expect((await b.sync.pull()).released).toBe(2); // the op, and C's wrap of the epoch for B
    expect((await heads(b)).map((h) => h.id)).toEqual([id]);
    expect(b.clock.last().wallMs).toBeGreaterThanOrEqual(START + TEN_MINUTES);
  });

  it("holds a Revise pulled before its Remember and releases it in the same cycle", async () => {
    const { a, b } = await world.pair();
    const c = await world.replica(START + 100_000);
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
    const { a, b } = await world.pair();
    await handMade(a, OP, { structure: { type: "future/v9" } });
    expect(await b.sync.pull()).toMatchObject({ held: 1, rejected: 0 });
    await b.sync.pull();
    expect(await held(b)).toEqual([[OP, "unsupported-type"]]);
  });

  it("rejects a part sent in the clear on anything but a key epoch", async () => {
    const { a, b } = await world.pair();
    await handMade(a, OP, { structure: { type: "pin/v1", chain: OP, value: true }, clear: true });
    expect(await b.sync.pull()).toMatchObject({ applied: 0, rejected: 1 });
    expect(await rejected(b)).toEqual([[OP, "invalid-part"]]);
  });

  it("rejects a header of another sync group", async () => {
    const { a, b } = await world.pair();
    const id = await write(a);
    await a.sync.push();
    world.relay().tamperHeader(id, { syncGroupId: "AAAAAAAAAAAAAAAAAAAAAA" });
    expect(await b.sync.pull()).toMatchObject({ applied: 0, rejected: 1 });
    expect(await rejected(b)).toEqual([[id, "wrong-group"]]);
  });

  it("releases an unknown signer's op in the cycle its DeviceAdd is applied", async () => {
    const { a, b } = await world.pair();
    const c = await world.replica(START + TEN_MINUTES);
    a.clock.advance(TEN_MINUTES); // C's DeviceAdd is ahead of B, so B holds it
    await enroll(a, c);
    await c.sync.pull();
    const id = await write(c);
    await c.sync.push();
    await b.sync.pull();
    expect((await held(b)).filter(([opId]) => opId === id)).toEqual([[id, "unknown-signer"]]);
    b.clock.advance(TEN_MINUTES);
    // The add, the op and C's wrap for B. The held add admits C, so the last two need no release.
    const { applied, released } = await b.sync.pull();
    expect(applied + released).toBe(3);
    expect((await heads(b)).map((h) => h.id)).toEqual([id]);
    expect(await held(b)).toEqual([]);
  });

  it("rejects a trusted device writing a trust op under another device's id", async () => {
    const { a, b } = await world.pair();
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
    const { a, b } = await world.pair();
    await strangerHeader(a, makeKey());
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
    const { a, b } = await world.pair();
    const id = await write(a);
    await a.sync.push();
    world.relay().tamperBody(id, part);
    await b.sync.pull();
    await b.sync.pull();
    expect(await heads(b)).toEqual([]);
    const [entry] = await b.store.sync.pending();
    expect(entry?.reason).toMatchObject({ kind: "awaiting-body", part, lastError: "hash-mismatch" });
  });

  it("asks for a missing body once per cycle, then backs off", async () => {
    const { a, b } = await world.pair();
    await write(a);
    world.relay().failNext("putBody", offline());
    await expect(a.sync.push()).rejects.toThrow("made up outage");
    let fetches = 0;
    const counting: Transport = {
      ...b.transport,
      getBody: (opId, part) => ((fetches += 1), b.transport.getBody(opId, part)),
    };
    const sync = b.restart(counting);
    const cycle = async (advanceMs = 0): Promise<number> => {
      b.clock.advance(advanceMs);
      const before = fetches;
      await sync.pull();
      return fetches - before;
    };
    expect([await cycle(), await cycle(), await cycle(), await cycle(29_000), await cycle(1000)]).toEqual([1, 1, 0, 0, 1]);
  });

  it("applies an op without its content once the relay says it is gone", async () => {
    const { a, b } = await world.pair();
    const id = await write(a);
    await a.sync.push();
    await a.transport.deleteBodies([id]);
    expect(await b.sync.pull()).toMatchObject({ applied: 1, held: 0 });
    expect(await b.store.memories.get(id)).toMatchObject({ status: "live", content: null });
    expect(await heads(b)).toEqual([]); // a head without content is not listed
  });

  it("holds an op of an epoch it has no key for", async () => {
    const { a, b } = await world.pair();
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
});
