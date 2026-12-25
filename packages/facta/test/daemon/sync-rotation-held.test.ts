import { describe, expect, it } from "vitest";
import { rotateRecovery } from "../../src/app/recovery-rotate.ts";
import { createRelaySetup, withSyncDeps } from "../../src/cli/wire.ts";
import { TransportError, type Transport } from "../../src/core/ports/index.ts";
import type { FactaPaths } from "../../src/home/paths.ts";
import { httpTransport, useRelays } from "../support/relay.ts";
import { enrollIn, startGroupIn, useSyncHomes } from "../support/sync-homes.ts";

/* A RecoveryRotate whose body never arrived: status says that no phrase recovers what is written now. */

const NOTICE =
  "A new recovery phrase set on another device has not fully arrived: what this device writes now cannot " +
  'be recovered with a phrase. If that device is not coming back, run "facta recovery rotate" here.';

/** Takes the rotation's headers and then no body: the device is cut off there. */
function cutAfterTheRotation(real: Transport): Transport {
  let dead = false;
  return {
    ...real,
    pushHeaders: async (headers) => {
      const answer = await real.pushHeaders(headers);
      dead ||= headers.some((header) => header.trustType === "recovery-rotate");
      return answer;
    },
    putBody: (...sent) => (dead ? Promise.reject(new TransportError("offline", "made up outage")) : real.putBody(...sent)),
  };
}

async function rotateIn(paths: FactaPaths, url: string, spy: (real: Transport) => Transport = (real) => real) {
  await withSyncDeps(paths, async ({ crypto, store, clock }) => {
    const deviceId = crypto.device().deviceId;
    const connect = (syncGroupId: string) =>
      spy(httpTransport({ baseUrl: url, syncGroupId, deviceId, sign: (message) => crypto.sign(message) }));
    const session = crypto.recovery.open(crypto.recovery.generatePhrase());
    try {
      await rotateRecovery({ relayUrl: url, store, crypto, clock, connect, log: () => undefined }, session);
    } finally {
      session.dispose();
    }
  });
}

describe("a rotation that is held for its body", { timeout: 60_000 }, () => {
  const relays = useRelays();
  const { home, daemon } = useSyncHomes();

  it("is named in status until this device rotates", async () => {
    const { url } = await relays();
    const config = { relay: { url }, sync: { mode: "manual" } };
    const [a, b] = [await home(config), await home(config)];
    await startGroupIn(a);
    await createRelaySetup(a, url).register();
    await enrollIn(a, b);
    const da = await daemon(a);
    await da.client.call("sync.run", {});
    const db = await daemon(b);
    await db.client.call("sync.run", {});
    expect((await db.client.call("sync.status", {})).sync.notice).toBeUndefined();

    await rotateIn(a, url, cutAfterTheRotation);
    await db.client.call("sync.run", {});
    expect((await db.client.call("sync.status", {})).sync.notice).toBe(NOTICE);

    await rotateIn(b, url);
    expect((await db.client.call("sync.status", {})).sync.notice).toBeUndefined();
  });
});
