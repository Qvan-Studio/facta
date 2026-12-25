import { describe, expect, it } from "vitest";
import { resetDevice } from "../../../src/app/device-reset.ts";
import { rotateRecovery } from "../../../src/app/recovery-rotate.ts";
import { TransportError, type Transport } from "../../../src/core/ports/index.ts";
import type { Replica } from "../../app/sync/replica.ts";
import { useRelays } from "../../support/relay.ts";
import { useTempDirs } from "../../support/temp-dir.ts";
import { partsOver, realGroup, remember, remove, restore, serviceOver, textsOn } from "./real-group.ts";

/* The relay takes a request whose answer is lost: it has ops this device still counts as unsent. */

const lost = () => new TransportError("offline", "made up: the answer was lost");

/** Loses, once, the answer of the `nth` pushHeaders, however many connections there are. */
function loseAnswer(nth: number) {
  let calls = 0;
  return (real: Transport): Transport => ({
    ...real,
    pushHeaders: async (headers) => {
      const answer = await real.pushHeaders(headers);
      if (++calls === nth) throw lost();
      return answer;
    },
  });
}

/**
 * A memory written between the commit of the wraps and their push goes out in that push, behind
 * them, and the answer for its header is lost. So the wraps count as sent and it does not.
 */
function loseWhatFollowsTheWraps(a: Replica, write: () => Promise<unknown>) {
  let written = false;
  let gone = false;
  const store: Replica["store"] = {
    ...a.store,
    transact: async (run) => {
      const result = await a.store.transact(run);
      const waiting = await a.store.sync.outbox(a.deviceId, 10);
      if (!written && waiting.some((entry) => entry.op.structure.type === "key-epoch/v1")) {
        written = true;
        a.clock.setWallMs(a.clock.wallMs() + 1_000); // room to stamp ahead of it
        await write();
      }
      return result;
    },
  };
  const spy = (real: Transport): Transport => ({
    ...real,
    pushHeaders: async (headers) => {
      const answer = await real.pushHeaders(headers);
      if (written && !gone && headers.some((header) => header.trustType === undefined)) {
        gone = true;
        throw lost();
      }
      return answer;
    },
  });
  return { store, spy };
}

describe("a lost answer, over the real relay", { timeout: 60_000 }, () => {
  const relays = useRelays(["--requests-per-minute", "1000000"]);
  const tempDir = useTempDirs();

  async function pair() {
    const { url } = await relays();
    const made = await realGroup(url, tempDir, 2);
    const [a, b] = made.devices as [Replica, Replica];
    let now = Date.now() + 10_000;
    const tick = (ms = 60_000) => {
      now += ms;
      for (const on of [a, b]) on.clock.setWallMs(now);
    };
    tick();
    await remember(a, "waiting to be sent");
    tick();
    /** Normal syncs, then: every memory on the peer, nothing left to send. */
    const settles = async (...texts: string[]) => {
      for (let i = 0; i < 5; i++) {
        for (const on of [a, b]) await serviceOver(on, { url }).syncOnce();
        tick(3_600_000);
      }
      expect(await textsOn(b)).toEqual([...texts].sort());
      expect(await a.store.sync.outboxCount(a.crypto.device().deviceId)).toBe(0);
    };
    const restores = async (phrase: string): Promise<boolean> => {
      const fresh = await made.replica();
      fresh.clock.setWallMs(now);
      return restore(fresh, phrase, { url }).then(() => true, () => false);
    };
    return { url, a, b, tick, settles, restores, phrase: made.phrase };
  }

  async function rotate(a: Replica, url: string, spy: (real: Transport) => Transport, store = a.store) {
    const phrase = a.crypto.recovery.generatePhrase();
    const session = a.crypto.recovery.open(phrase);
    await rotateRecovery({ ...partsOver(a, { url, spy }), store }, session).catch(() => undefined);
    session.dispose();
    return phrase;
  }

  it.each([1, 2, 3, 4])("during a rotation, of push request %i, holds nothing back", async (nth) => {
    const { url, a, tick, settles, restores, phrase } = await pair();

    const next = await rotate(a, url, loseAnswer(nth));
    tick();
    await remember(a, "written afterwards");

    await settles("waiting to be sent", "written afterwards");
    expect((await restores(next)) || (await restores(phrase))).toBe(true);
  });

  it("of what went out behind the wraps holds nothing back", async () => {
    const { url, a, settles, restores, phrase } = await pair();

    const { store, spy } = loseWhatFollowsTheWraps(a, () => remember(a, "written meanwhile"));

    const next = await rotate(a, url, spy, store);

    await settles("waiting to be sent", "written meanwhile");
    expect((await restores(next)) || (await restores(phrase))).toBe(true);
  });

  it("during a removal holds nothing back", async () => {
    const { url } = await relays();
    const { devices } = await realGroup(url, tempDir, 3);
    const [a, b, c] = devices as [Replica, Replica, Replica];
    for (const on of devices) on.clock.setWallMs(Date.now() + 10_000);
    await remember(a, "waiting to be sent");
    for (const on of devices) on.clock.setWallMs(Date.now() + 20_000);

    const done = await remove(a, c.deviceId, { url, spy: loseAnswer(1) });
    expect(done.notSent).not.toBeNull();

    for (let i = 0; i < 3; i++) for (const on of [a, b]) await serviceOver(on, { url }).syncOnce();
    expect(await textsOn(b)).toEqual(["waiting to be sent"]);
    expect(await a.store.sync.outboxCount(a.deviceId)).toBe(0);
  });

  it.each([1, 2])("during a reset, of push request %i, holds nothing back", async (nth) => {
    const { url, a, tick, settles } = await pair();
    const spy = loseAnswer(nth);
    const reset = () => resetDevice(partsOver(a, { url, spy }), { force: true, localConfirmed: false, time: String });

    await expect(reset()).rejects.toThrow();
    tick();
    await reset();

    await settles("waiting to be sent");
  });
});
