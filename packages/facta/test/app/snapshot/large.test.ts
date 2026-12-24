import { describe, expect, it } from "vitest";
import { useRelays, httpTransport } from "../../support/relay.ts";
import { useTempDirs } from "../../support/temp-dir.ts";
import { enroll, makeReplica, startGroup, type Connect } from "../sync/replica.ts";
import { DAY_MS, digest, latestBlob, openHeads, rememberMany, statusOf } from "./support.ts";

/*
 * A heads section larger than one op part may be (262,144 bytes is about 2,427 references), all the
 * way: built and uploaded by the trigger, taken by the real relay, downloaded, verified, applied.
 * Only the bodies of the bulk ops stay in this process: thousands of them would take minutes.
 */

const HEADS = 2600;

describe("a snapshot of a large group", () => {
  const relays = useRelays();
  const tempDir = useTempDirs();

  it("is made by the trigger and bootstraps a new device", async () => {
    const { url } = await relays();
    const bodies = new Map<string, Uint8Array>();
    let local = false;
    const connect: Connect = ({ deviceId, syncGroupId, crypto }) => {
      const http = httpTransport({ baseUrl: url, syncGroupId, deviceId, sign: (message) => crypto.sign(message) });
      return {
        ...http,
        putBody: async (opId, part, bytes) => {
          if (local) bodies.set(`${opId}:${part}`, bytes);
          else await http.putBody(opId, part, bytes);
        },
        getBody: async (opId, part) => {
          const bytes = bodies.get(`${opId}:${part}`);
          return bytes === undefined ? http.getBody(opId, part) : { kind: "ok", bytes };
        },
      };
    };
    const a = await makeReplica(await tempDir(), connect);
    await startGroup(a);
    await a.sync.registerGroup();
    const c = await makeReplica(await tempDir(), connect);
    await enroll(a, c);
    local = true;
    await rememberMany(a, HEADS);
    await a.sync.syncOnce();
    a.clock.advance(31 * DAY_MS);
    await a.sync.syncOnce();
    expect((await statusOf(a)).snapshot).toMatchObject({ lastProduceError: null });
    expect((await statusOf(a)).snapshot.lastProducedAt).not.toBeNull();
    expect(openHeads(a, await latestBlob(a))).toHaveLength(HEADS);

    await c.sync.syncOnce();

    expect((await statusOf(c)).snapshot.lastBootstrapAt).not.toBeNull();
    // Content beyond the first cycle's share arrives over the following ones.
    for (let cycle = 0; cycle < 40 && (await c.store.memories.unfetchedHeads()).length > 0; cycle += 1) {
      await c.sync.syncOnce();
    }
    expect(await c.store.memories.unfetchedHeads()).toEqual([]);
    // A head counts only once it has its content.
    expect(await digest(c)).toBe(await digest(a));
  }, 240_000);
});
