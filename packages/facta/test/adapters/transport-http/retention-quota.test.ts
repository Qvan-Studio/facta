import { describe, expect, it } from "vitest";
import { contentOnRelay, device, remember, type Device } from "../../app/retention/support.ts";
import { CTX, startGroup, type Connect } from "../../app/sync/replica.ts";
import { httpTransport, useRelays } from "../../support/relay.ts";
import { useTempDirs } from "../../support/temp-dir.ts";

/*
 * Forgetting in a full group, over the real relay. The byte counts are those of this setup: a new
 * group holds about 7,000, a memory of LONG about 5,100 more (4,400 of them its content), and a
 * Forget costs about 1,000.
 */

const LONG = "x".repeat(4000);
const UPLOADED = 12_135; // a new group and one long memory
const full = { kind: "over-quota" };

/** One device whose group holds `old` and then has no room for a second long memory. */
async function fullGroup(dir: string, url: string): Promise<{ a: Device; old: string }> {
  const connect: Connect = ({ deviceId, syncGroupId, crypto }) =>
    httpTransport({ baseUrl: url, syncGroupId, deviceId, sign: (message) => crypto.sign(message) });
  const a = await device(dir, connect);
  await startGroup(a);
  await a.sync.registerGroup();
  const old = await remember(a, LONG);
  await a.sync.syncOnce();
  await remember(a, "y".repeat(4000)); // unlike LONG, or it would be a revision of it
  await expect(a.sync.syncOnce()).rejects.toMatchObject(full);
  await a.memory.forget(CTX, { id: old });
  return { a, old };
}

describe("forgetting in a full group, over the real relay", { timeout: 30_000 }, () => {
  const relaysWithRoom = useRelays(["--max-group-bytes", String(UPLOADED + 3000)]);
  const relaysWithout = useRelays(["--max-group-bytes", String(UPLOADED + 900)]);
  const tempDir = useTempDirs();

  it("frees space when the Forget still fits", async () => {
    const { a, old } = await fullGroup(await tempDir(), (await relaysWithRoom()).url);
    await expect(a.sync.syncOnce()).rejects.toMatchObject(full);
    expect(await contentOnRelay(a, old)).toBe("gone");
    await a.sync.syncOnce(); // the memory that did not fit does now
    expect(await a.store.sync.outboxCount(a.deviceId)).toBe(0);
  });

  it("cannot free space when the group has no room for the Forget itself", async () => {
    const { a, old } = await fullGroup(await tempDir(), (await relaysWithout()).url);
    await expect(a.sync.syncOnce()).rejects.toMatchObject(full);
    expect(await contentOnRelay(a, old)).toBe("ok");
    expect(await a.store.sync.relayDeletesQueued()).toBe(1);
  });
});
