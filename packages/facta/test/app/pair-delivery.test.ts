import { describe, expect, it } from "vitest";
import type { PairSync } from "../../src/app/pairing-channel.ts";
import { TransportError, type PairingMailbox } from "../../src/core/ports/index.ts";
import { runPairing, usePairingWorld, type Side } from "./pairing-world.ts";

/* One passing error after the DeviceAdd must not leave a trusted device without its keys. */

const PAIRED = { status: "paired" };
const away = () => new TransportError("offline", "the relay could not be reached");

/** A's mailbox, whose write of `a-grant` goes through `write` the first `times` times. */
function flakyGrant(side: Side, times: number, write: (put: () => Promise<unknown>) => Promise<never>) {
  const mailbox = side.deps().mailbox;
  const tries: string[] = [];
  const flaky: PairingMailbox = {
    ...mailbox,
    putSlot: async (id, slot, body) => {
      if (slot !== "a-grant") return mailbox.putSlot(id, slot, body);
      tries.push(slot);
      return tries.length > times ? mailbox.putSlot(id, slot, body) : write(() => mailbox.putSlot(id, slot, body));
    },
  };
  return { mailbox: flaky, tries };
}

const failing = (error: () => Error) => async (): Promise<never> => {
  throw error();
};

describe("passing errors after the new device is added", () => {
  const world = usePairingWorld();

  it.each([
    ["the relay is busy", () => new TransportError("rate-limited", "busy", 429, 1_000)],
    ["the relay is away", away],
    ["the relay fails", () => new TransportError("server", "broken", 500)],
    ["the daemon is slow to answer", () => new Error("the daemon did not complete the handshake")],
  ])("pushes again when %s", async (_name, error) => {
    const a = await world.host();
    const j = await world.side();
    const push = a.deps().sync.push;
    let failures = 2;
    const sync: PairSync = { ...a.deps().sync, push: () => (failures-- > 0 ? failing(error)() : push()) };

    const run = await runPairing(a, j, { a: { sync } });

    expect(run.a).toMatchObject(PAIRED);
    expect(run.j).toMatchObject(PAIRED);
  });

  it("writes the grant again when the relay was away", async () => {
    const a = await world.host();
    const j = await world.side();
    const flaky = flakyGrant(a, 1, failing(away));

    const run = await runPairing(a, j, { a: { mailbox: flaky.mailbox } });

    expect(run.a).toMatchObject(PAIRED);
    expect(run.j).toMatchObject(PAIRED);
    expect(flaky.tries).toHaveLength(2);
  });

  it("counts the grant as delivered when only the relay's answer was lost", async () => {
    const a = await world.host();
    const j = await world.side();
    const flaky = flakyGrant(a, 1, async (put) => {
      await put();
      throw away();
    });

    const run = await runPairing(a, j, { a: { mailbox: flaky.mailbox } });

    expect(run.a).toMatchObject(PAIRED);
    expect(run.j).toMatchObject(PAIRED);
  });

  it("gives up after a few tries and does not claim the device has no keys", async () => {
    const a = await world.host();
    const j = await world.side();
    const flaky = flakyGrant(a, 100, failing(away));

    await expect(runPairing(a, j, { a: { mailbox: flaky.mailbox } })).rejects.toThrow("may not have received its keys");

    expect(flaky.tries.length).toBeGreaterThan(1);
    expect(flaky.tries.length).toBeLessThan(10);
  });
});
