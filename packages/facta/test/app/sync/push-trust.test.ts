import type { OpHeader } from "../../../src/core/op/header.ts";
import { describe, expect, it } from "vitest";
import { applyOpsInTx } from "../../../src/app/apply-ops.ts";
import { sealer } from "../../../src/app/sync/seal.ts";
import { buildTrustOp } from "../../../src/app/trust-ops.ts";
import type { Op, Structure } from "../../../src/core/op/types.ts";
import { TransportError, type Transport } from "../../../src/core/ports/index.ts";
import { enroll, heads, START, type Replica } from "./replica.ts";
import { offline, useWorld, write } from "./world.ts";

/* A removal and the epoch that follows it leave together, ahead of what was written after them. */

describe("pushing trust ops", () => {
  const world = useWorld();

  async function three() {
    const { a, b } = await world.pair();
    const c = await world.replica();
    await enroll(a, c);
    await a.sync.syncOnce();
    await b.sync.pull();
    a.clock.setWallMs(START + 1_000);
    return { a, b, c };
  }

  async function commit(on: Replica, structure: Structure): Promise<Op> {
    const deps = { store: on.store, clock: on.clock, deviceId: on.deviceId, syncGroupId: on.syncGroupId() };
    const op = await buildTrustOp(deps, structure);
    await on.store.transact((tx) => applyOpsInTx(tx, [op]));
    return op;
  }

  /** A DeviceRemove of `gone` and a new epoch for `rest`, committed here and not sent. */
  async function removal(a: Replica, gone: Replica, rest: readonly Replica[]) {
    const epochId = await a.crypto.createEpoch();
    const wrappedKeys = rest.map((to) => ({
      recipient: to.deviceId,
      wrapped: a.crypto.wrapKey(epochId, to.crypto.device().kemPublicKey),
    }));
    const remove = await commit(a, { type: "device-remove/v1", key: gone.deviceId });
    const epoch = await commit(a, { type: "key-epoch/v1", epochId, wrappedKeys });
    return { epochId, ids: [remove.opId, epoch.opId] };
  }

  function watched(a: Replica) {
    const requests: (readonly OpHeader[])[] = [];
    const transport: Transport = {
      ...a.transport,
      pushHeaders: (headers) => (requests.push(headers), a.transport.pushHeaders(headers)),
    };
    return { requests, transport };
  }

  const requestsOf = (requests: readonly (readonly OpHeader[])[], id: string) =>
    requests.filter((headers) => headers.some((h) => h.opId === id));

  it.each([0, 99])("sends a removal and its epoch in one request, after %i ordinary ops", async (before) => {
    const { a, b, c } = await three();
    for (let i = 0; i < before; i += 1) await write(a, `Made-up note ${i}`);
    const { ids } = await removal(a, c, [a, b]);
    const { requests, transport } = watched(a);

    await a.restart(transport).push();

    const [request, ...others] = requestsOf(requests, ids[0] as string);
    expect(others).toEqual([]);
    expect(request?.map((h) => h.opId)).toEqual(ids);
  });

  it("uploads every structure of a trust unit before its contents", async () => {
    const { a, b, c } = await three();
    await removal(a, c, [a, b]);
    const parts: string[] = [];
    await a.restart({ ...a.transport, putBody: (id, part, bytes) => (parts.push(part), a.transport.putBody(id, part, bytes)) }).push();
    expect(parts).toEqual(["structure", "structure", "content", "content"]);
  });

  it("resumes after a crash between the headers and the bodies", async () => {
    const { a, b, c } = await three();
    const { epochId } = await removal(a, c, [a, b]);
    world.relay().failNext("putBody", offline());
    await expect(a.sync.push()).rejects.toThrow("made up outage");

    await a.restart().push();
    await b.sync.pull();

    expect(b.crypto.currentEpochId()).toBe(epochId);
    expect(await a.store.sync.outboxCount(a.deviceId)).toBe(0);
  });

  it("takes up a new epoch before it seals anything", async () => {
    const { a, b, c } = await three();
    const { epochId } = await removal(a, c, [a, b]);
    expect(a.crypto.currentEpochId()).not.toBe(epochId);
    await write(a, "Written after the removal");

    await a.sync.push();

    expect(a.crypto.currentEpochId()).toBe(epochId);
    await b.sync.pull();
    expect((await heads(b)).map((h) => h.text)).toEqual(["Written after the removal"]);
  });

  const forbidden = (opId: string) => new TransportError("forbidden", "made up refusal", 403, undefined, opId);

  it("records an op the relay refuses for its foreign signer, and sends the rest next time", async () => {
    const { a, b } = await three();
    const genesis = a.crypto.group()!.recovery.signPublicKey;
    // An unsent op of this device that another key signed, as a lost rotation leaves one.
    const foreign = await commit(a, { type: "device-remove/v1", key: b.deviceId });
    const envelope = (await sealer(a.deps()))(foreign);
    await a.store.transact((tx) => {
      // Sealed as it would have been by that key: the memory relay checks no signature.
      tx.sync.saveEnvelope(foreign.opId, { ...envelope, header: { ...envelope.header, signerKey: genesis } });
      tx.sync.setPushState([foreign.opId], "sealed");
    });
    world.relay().failNext("pushHeaders", forbidden(foreign.opId));

    expect(await a.sync.push()).toEqual({ pushed: 0, conflicts: 1 });
    await write(a, "Written behind the refused op");

    expect(await a.sync.push()).toMatchObject({ pushed: 1 });
    expect((await a.store.sync.rejected(5)).map((e) => [e.opId, e.why])).toEqual([[foreign.opId, "conflict"]]);
    await b.sync.pull();
    expect((await heads(b)).map((h) => h.text)).toEqual(["Written behind the refused op"]);
  });

  /** An unsent RecoveryRotate and, as a rotation makes it, the removal of the genesis key under the new one. */
  async function unsentRotation(a: Replica) {
    const session = a.crypto.recovery.open(a.crypto.recovery.generatePhrase());
    const keys = session.publicKeys;
    session.dispose();
    const rotate = await commit(a, { type: "recovery-rotate/v1", ...keys });
    const removal = await commit(a, { type: "device-remove/v1", key: a.crypto.group()!.recovery.signPublicKey });
    const envelope = (await sealer(a.deps()))(removal);
    await a.store.transact((tx) => {
      tx.sync.saveEnvelope(removal.opId, { ...envelope, header: { ...envelope.header, signerKey: keys.signPublicKey } });
      tx.sync.setPushState([removal.opId], "sealed");
    });
    return { rotate, removal };
  }

  it("keeps the removal of the genesis key that the current recovery key signed, whatever the relay says", async () => {
    const { a } = await three();
    const { rotate, removal } = await unsentRotation(a);
    world.relay().failNext("pushHeaders", forbidden(removal.opId));

    await expect(a.sync.push()).rejects.toMatchObject({ kind: "forbidden" });

    const waiting = await a.store.sync.outbox(a.deviceId, 10);
    expect(waiting.map((entry) => entry.opId)).toEqual([rotate.opId, removal.opId]);
    expect(await a.store.sync.rejected(5)).toEqual([]);
  });

  it("drops that removal when the relay refused its rotation", async () => {
    const { a } = await three();
    const { rotate, removal } = await unsentRotation(a);
    world.relay().failNext("pushHeaders", new TransportError("conflict", "made up conflict", 409, undefined, rotate.opId));
    await a.sync.push();
    world.relay().failNext("pushHeaders", forbidden(removal.opId));

    await a.sync.push();

    expect(await a.store.ops.header(removal.opId)).toBeNull();
  });

  it("still throws a refusal of an op this device signed", async () => {
    const { a, b, c } = await three();
    const { ids } = await removal(a, c, [a, b]);
    world.relay().failNext("pushHeaders", forbidden(ids[0] as string));

    await expect(a.sync.push()).rejects.toMatchObject({ kind: "forbidden" });
    expect(await a.store.sync.outboxCount(a.deviceId)).toBe(2);
  });

  it("sends a removal that waits behind content a full group refused", async () => {
    const { a, b, c } = await three();
    const id = await write(a, "Too big for the group");
    a.clock.setWallMs(START + 2_000);
    const { ids } = await removal(a, c, [a, b]);
    const full: Transport = {
      ...a.transport,
      putBody: async (opId, part, bytes) => {
        if (opId === id) throw new TransportError("over-quota", "made up refusal");
        await a.transport.putBody(opId, part, bytes);
      },
    };

    await expect(a.restart(full).push()).rejects.toMatchObject({ kind: "over-quota" });

    expect((await a.store.sync.outbox(a.deviceId, 10)).map((e) => e.opId)).toEqual([id]);
    await b.sync.pull();
    for (const opId of ids) expect(await b.store.ops.header(opId)).not.toBeNull();
  });

  it("drops a re-wrap a full group refuses, so what is behind it still leaves", async () => {
    const { a, b } = await three();
    const epochId = a.crypto.currentEpochId() as string;
    const wrapped = a.crypto.wrapKey(epochId, b.crypto.device().kemPublicKey);
    const rewrap = await commit(a, { type: "key-epoch/v1", epochId, wrappedKeys: [{ recipient: b.deviceId, wrapped }] });
    const id = await write(a, "Written behind the re-wrap");
    const full: Transport = {
      ...a.transport,
      pushHeaders: async (headers) => {
        if (headers.some((h) => h.opId === rewrap.opId)) throw new TransportError("over-quota", "made up refusal");
        return a.transport.pushHeaders(headers);
      },
    };

    expect(await a.restart(full).push()).toEqual({ pushed: 1, conflicts: 0 });

    expect(await a.store.ops.header(rewrap.opId)).toBeNull();
    expect((await a.store.ops.header(id))?.opId).toBe(id);
    expect(await a.store.sync.outboxCount(a.deviceId)).toBe(0);
    expect(await a.store.sync.rejected(5)).toEqual([]);
  });
});
