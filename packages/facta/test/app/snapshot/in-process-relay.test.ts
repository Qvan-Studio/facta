import { describe, expect, it } from "vitest";
import type { TransportError } from "../../../src/core/ports/index.ts";
import { CONTENT_PER_CYCLE } from "../../../src/app/snapshot/apply.ts";
import { write } from "../sync/world.ts";
import { heads, makeReplica, startGroup, type Connect } from "../sync/replica.ts";
import { httpTransport, useRelays } from "../../support/relay.ts";
import { useTempDirs } from "../../support/temp-dir.ts";
import { richHistory } from "./history.ts";
import { enroll } from "../sync/replica.ts";
import { digest, produce, rememberMany, spyOn, statusOf, syncOver } from "./support.ts";

describe("a snapshot over a real relay", () => {
  const relays = useRelays();
  const tempDir = useTempDirs();

  it("is uploaded, listed, verified and applied", async () => {
    const { url } = await relays();
    const connect: Connect = ({ deviceId, syncGroupId, crypto }) =>
      httpTransport({ baseUrl: url, syncGroupId, deviceId, sign: (message) => crypto.sign(message) });
    const a = await makeReplica(await tempDir(), connect);
    const b = await makeReplica(await tempDir(), connect);
    await startGroup(a);
    await a.sync.registerGroup();
    await enroll(a, b);
    await richHistory(a, b);
    const c = await makeReplica(await tempDir(), connect);
    await enroll(a, c);
    const { snapshotId } = await produce(a);

    const spy = spyOn(c.transport);
    await syncOver(c, spy.transport).syncOnce();

    expect((await statusOf(c)).snapshot).toMatchObject({ lastSeenId: snapshotId, lastRejection: null });
    expect(spy.bodies.filter((key) => key.endsWith(":structure"))).toEqual([]);
    expect(await digest(c)).toBe(await digest(a));
    expect(await heads(c)).toEqual(await heads(a));
  }, 30_000);

  /** A relay holding a snapshot of `notes` memories, restarted with `limit` for a new device C. */
  async function limited(notes: number, limit: number) {
    let offsetMs = 0;
    const now = (): number => Date.now() + offsetMs;
    const roomy = await relays(now);
    let url = roomy.url;
    const connect: Connect = ({ deviceId, syncGroupId, crypto }) =>
      httpTransport({ baseUrl: url, syncGroupId, deviceId, sign: (message) => crypto.sign(message), nowMs: now });
    const a = await makeReplica(await tempDir(), connect);
    await startGroup(a);
    await a.sync.registerGroup();
    const c = await makeReplica(await tempDir(), connect);
    await enroll(a, c);
    await rememberMany(a, notes);
    await a.sync.syncOnce();
    await produce(a);
    await roomy.close();
    url = (await relays(now, { requestsPerMinute: limit, dataDir: roomy.dataDir })).url;
    return { c, nextWindow: (): void => void (offsetMs += 61_000) };
  }

  it("does not hold a new device's own ops back, however low the limit", async () => {
    const { c, nextWindow } = await limited(60, 12);
    await write(c, "Tabs, not spaces");
    nextWindow();

    await expect(c.sync.syncOnce()).rejects.toMatchObject({ kind: "rate-limited" });

    expect(await c.store.sync.outboxCount(c.deviceId)).toBe(0);
  }, 60_000);

  it("leaves requests for the pull when there are more heads than the limit", async () => {
    const { c, nextWindow } = await limited(CONTENT_PER_CYCLE + 150, CONTENT_PER_CYCLE + 140);
    await write(c, "Tabs, not spaces");
    nextWindow();

    await c.sync.syncOnce();

    expect(await c.store.sync.outboxCount(c.deviceId)).toBe(0);
    expect((await statusOf(c)).snapshot.lastBootstrapAt).not.toBeNull();
  }, 120_000);

  it("finishes over several attempts when the rate limit is below the number of heads", async () => {
    // One clock for the relay and the signers; each attempt starts in a fresh rate window.
    let offsetMs = 0;
    const now = (): number => Date.now() + offsetMs;
    const roomy = await relays(now);
    let url = roomy.url;
    const connect: Connect = ({ deviceId, syncGroupId, crypto }) =>
      httpTransport({ baseUrl: url, syncGroupId, deviceId, sign: (message) => crypto.sign(message), nowMs: now });
    const a = await makeReplica(await tempDir(), connect);
    await startGroup(a);
    await a.sync.registerGroup();
    const c = await makeReplica(await tempDir(), connect);
    await enroll(a, c);
    for (let i = 0; i < 60; i += 1) await write(a, `Made-up note ${i}`);
    await a.sync.syncOnce();
    await produce(a);
    await roomy.close();
    url = (await relays(now, { requestsPerMinute: 12, dataDir: roomy.dataDir })).url;

    const counts: number[] = [];
    let last: unknown = null;
    for (let attempt = 0; attempt < 12 && (await statusOf(c)).snapshot.lastBootstrapAt === null; attempt += 1) {
      offsetMs += 61_000;
      last = await c.sync.syncOnce().then(
        () => null,
        (error: unknown) => (error as TransportError).kind,
      );
      counts.push((await heads(c)).length);
    }

    expect((await statusOf(c)).snapshot).toMatchObject({ lastRejection: null });
    // More than the 5 failed tries a bootstrap is allowed: being rate limited is not one.
    expect(counts.length).toBeGreaterThan(5);
    expect(counts.every((count, i) => count > (counts[i - 1] ?? 0))).toBe(true);
    expect(counts.at(-1)).toBe(60);
    expect([null, "rate-limited"]).toContain(last);
  }, 60_000);
});
