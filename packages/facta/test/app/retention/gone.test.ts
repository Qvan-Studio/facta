import { describe, expect, it } from "vitest";
import { sendRelayDeletes } from "../../../src/app/retention.ts";
import { readSyncStatus } from "../../../src/app/sync/status.ts";
import { DAY_MS } from "../../../src/core/keeper.ts";
import type { Transport } from "../../../src/core/ports/index.ts";
import { apply } from "../../contract/harness.ts";
import { forget, remember as rememberOp, resetOpBuilders } from "../../support/ops.ts";
import { CTX, enroll } from "../sync/replica.ts";
import { offline } from "../sync/world.ts";
import {
  contentOnRelay, converge, deleted, fetched, passDays, remember, retention, touch, useDevices, versionTexts, type Device,
} from "./support.ts";

const TEXT = "Use pnpm in this repo";

const retentionStatus = async (on: Device) =>
  (
    await readSyncStatus({
      store: on.store, clock: on.clock, crypto: on.crypto, localDeviceId: on.deviceId, relayUrl: null, mode: "manual",
      loop: { state: "idle", lastPushAt: null, lastPullAt: null, nextAttemptAt: null, lastError: null },
      indexingBacklog: () => Promise.resolve(0),
    })
  ).retention;

describe("what the relay says is gone", () => {
  const devices = useDevices();

  it("never removes content a device already holds, and warns after 7 days when nothing explains it", async () => {
    const { a, b } = await devices.pair();
    const id = await remember(a, TEXT);
    await a.sync.push();
    await a.transport.deleteBodies([id]); // nothing in the log justifies this

    await converge(a, b);
    expect(await versionTexts(a, id)).toEqual([TEXT]);
    expect(await versionTexts(b, id)).toEqual([null]);
    expect(fetched(b, id, "content")).toBe(1);
    expect((await retentionStatus(b)).contentGone).toEqual([]);
    passDays(7, b);
    expect((await retentionStatus(b)).contentGone).toEqual([
      { opId: id, deviceId: a.deviceId, seenAt: b.clock.wallMs() - 7 * DAY_MS },
    ]);

    await a.memory.forget(CTX, { id });
    await a.sync.syncOnce();
    await b.sync.pull();
    expect([(await retentionStatus(b)).contentGone, await b.store.sync.contentGone()]).toEqual([[], []]);
  });

  it("does not warn about content deleted by an Expire that a later revival set aside", async () => {
    const { a, b } = await devices.pair();
    const id = await remember(a, TEXT);
    await converge(a, b);
    passDays(181, a, b);
    await a.memory.prune(CTX);
    await converge(a, b);
    passDays(91, a, b);
    await retention(a).sweepExpired();
    await retention(b).sweepExpired();
    await converge(a, b);
    await a.memory.pin(CTX, { id, value: true });
    await converge(a, b);

    const c = await devices.device();
    passDays(272, c);
    await enroll(a, c);
    await c.sync.pull();
    expect((await c.store.sync.contentGone()).map((e) => e.opId)).toEqual([id]);
    passDays(30, c);
    expect((await retentionStatus(c)).contentGone).toEqual([]);
  });

  it("never applies an op whose structure is gone, retries it once a day and reports it", async () => {
    const { a, b } = await devices.pair();
    const id = await remember(a, TEXT);
    await a.sync.push();
    const inner = b.transport;
    const broken: Transport = {
      ...inner,
      getBody: (opId, part) =>
        opId === id && part === "structure" ? Promise.resolve({ kind: "gone" }) : inner.getBody(opId, part),
    };
    let asked = 0;
    const sync = b.restart({ ...broken, getBody: (opId, part) => ((asked += opId === id ? 1 : 0), broken.getBody(opId, part)) });

    await sync.pull();
    const [entry] = await b.store.sync.pending();
    expect(entry?.reason).toMatchObject({ kind: "awaiting-body", part: "structure", lastError: "gone" });
    expect(entry?.nextAttemptAt).toBe(b.clock.wallMs() + DAY_MS);
    b.clock.advance(DAY_MS - 1);
    await sync.pull();
    expect(asked).toBe(1);
    b.clock.advance(1);
    await sync.pull();
    expect(asked).toBe(2);
    expect(await b.store.memories.get(id)).toBeNull();
    expect((await retentionStatus(b)).lostStructures.map((l) => l.opId)).toEqual([id]);
  });

  it("keeps deletes queued through a transport error, sends at most 1000 at a time, and still pulls", async () => {
    const { a, b } = await devices.pair();
    const id = await remember(a, TEXT);
    await a.sync.push();
    await a.memory.forget(CTX, { id });
    const down: Transport = { ...a.transport, deleteBodies: () => Promise.reject(offline()) };
    const theirs = await remember(b, "Deploy with docker");
    await b.sync.push();
    await expect(a.restart(down).syncOnce()).rejects.toThrow("made up outage");
    expect(await a.store.sync.relayDeletesQueued()).toBe(1);
    expect(await versionTexts(a, theirs)).toEqual(["Deploy with docker"]);
    expect((await retentionStatus(a)).queuedRelayDeletes).toBe(1);
    expect(await retention(a).sendRelayDeletes()).toEqual({ sent: 1 });
    expect([await a.store.sync.relayDeletesQueued(), await contentOnRelay(a, id)]).toEqual([0, "gone"]);
    expect(deleted(a)).toEqual([id]);
  });

  it("batches deletes by 1000", async () => {
    const { a } = await devices.pair();
    resetOpBuilders();
    const versions = Array.from({ length: 2500 }, () => rememberOp());
    const forgets = versions.map((v) => forget(v.opId, [v.opId]));
    await apply(a.store, ...versions, ...forgets);
    await a.store.transact((tx) => tx.sync.setPushState([...versions, ...forgets].map((op) => op.opId), "complete"));
    const sizes: number[] = [];
    const counting: Transport = { ...a.transport, deleteBodies: async (batch) => void sizes.push(batch.length) };
    expect(await sendRelayDeletes(a.store, counting, a.clock.wallMs())).toBe(2500);
    expect(sizes).toEqual([1000, 1000, 500]);
  });

  it("does not delete on the relay what was revived after the sweep queued it, until it expires again", async () => {
    const { a, b } = await devices.pair();
    const id = await remember(a, TEXT);
    await converge(a, b);
    passDays(181, a, b);
    await a.memory.prune(CTX);
    await converge(a, b);
    passDays(91, a, b);
    await retention(a).sweepExpired(); // queued, not sent yet
    await touch(b, id, "surfaced"); // revives without making the chain a keeper for good
    await b.sync.push();
    await a.sync.pull(); // the revival arrives before the delete goes out

    await converge(a, b);
    expect(deleted(a)).toEqual([]);
    expect(await contentOnRelay(b, id)).toBe("ok");
    expect(await versionTexts(b, id)).toEqual([TEXT]);

    passDays(181, a, b);
    await a.memory.prune(CTX);
    await a.sync.syncOnce();
    expect(deleted(a)).toEqual([]); // expired again, but not for 90 days yet
    passDays(90, a, b);
    await a.sync.syncOnce();
    expect(deleted(a)).toEqual([id]);
  });
});
