import { describe, expect, it } from "vitest";
import { removeDevices } from "../../src/app/device-remove.ts";
import { resetDevice } from "../../src/app/device-reset.ts";
import { rekeyIfNeeded } from "../../src/app/rekey.ts";
import { rotateRecovery } from "../../src/app/recovery-rotate.ts";
import { withNewEpoch } from "../../src/app/trust-ops.ts";
import type { Crypto, Store } from "../../src/core/ports/index.ts";
import { partsOf } from "./command-parts.ts";
import { commitDeviceRemove } from "./lone-removal.ts";
import { enroll, type Replica } from "./sync/replica.ts";
import { useWorld } from "./sync/world.ts";

/* A new epoch key stays in the key file only if the ops that introduce it reach a transaction. */

interface Over {
  readonly crypto: Crypto;
  readonly store: Store;
}

type World = ReturnType<typeof useWorld>;
type Command = (world: World) => Promise<{ on: Replica; run(over: Over): Promise<unknown> }>;

async function three(world: World) {
  const [{ a, b }, c] = [await world.pair(), await world.replica()];
  await enroll(a, c);
  for (const on of [a, b, c]) await on.sync.syncOnce();
  return { a, c };
}

const COMMANDS: Readonly<Record<string, Command>> = {
  "the automatic re-key": async (world) => {
    const { a, c } = await three(world);
    await commitDeviceRemove(a, c);
    const { clock, deviceId } = a;
    const log = (event: (typeof a.logs)[number]) => void a.logs.push(event);
    const deps = { clock, localDeviceId: deviceId, log, joinPending: () => false };
    return { on: a, run: (over) => rekeyIfNeeded({ ...deps, ...over }) };
  },
  "a removal": async (world) => {
    const { a, c } = await three(world);
    const { clock, deviceId } = a;
    const deps = { clock, deviceId, syncGroupId: a.syncGroupId(), log: () => undefined, sync: null };
    return { on: a, run: (over) => removeDevices({ ...deps, ...over }, [c.deviceId]) };
  },
  "a device reset": async (world) => {
    const { a } = await world.pair();
    const options = { force: true, localConfirmed: false, time: String };
    return { on: a, run: (over) => resetDevice(partsOf(a, world.relay(), over), options) };
  },
  "a rotation": async (world) => {
    const { a } = await world.pair();
    const session = a.crypto.recovery.open(a.crypto.recovery.generatePhrase());
    return { on: a, run: (over) => rotateRecovery(partsOf(a, world.relay(), over), session) };
  },
};

describe("the key of a new epoch", () => {
  const world = useWorld();

  it.each(Object.keys(COMMANDS))("is taken out again when %s fails to build its ops", async (name) => {
    const { on, run } = await COMMANDS[name]!(world);
    const held = on.crypto.epochIds();
    let failed = 0;
    const wrapKey: Crypto["wrapKey"] = (epochId, key) => {
      if (held.includes(epochId)) return on.crypto.wrapKey(epochId, key);
      failed += 1;
      throw new Error("made up: no wrap");
    };

    await expect(run({ crypto: { ...on.crypto, wrapKey }, store: on.store })).rejects.toThrow("made up: no wrap");

    expect(failed).toBe(1);
    expect(on.crypto.epochIds()).toEqual(held);
  });

  it.each(Object.keys(COMMANDS))("is kept when the transaction of %s throws", async (name) => {
    const { on, run } = await COMMANDS[name]!(world);
    const held = on.crypto.epochIds().length;
    // Only the commit after the new key: it may have gone through before it threw.
    const transact: Store["transact"] = (work) =>
      on.crypto.epochIds().length > held ? Promise.reject(new Error("made up: no commit")) : on.store.transact(work);

    await expect(run({ crypto: on.crypto, store: { ...on.store, transact } })).rejects.toThrow("made up: no commit");

    expect(on.crypto.epochIds()).toHaveLength(held + 1);
  });
});

describe("withNewEpoch", () => {
  const fake = (discard: () => Promise<void> = async () => undefined) => {
    const discarded: string[] = [];
    const logged: string[] = [];
    const crypto = {
      createEpoch: async () => "made-up-epoch",
      discardEpoch: async (epochId: string) => (discarded.push(epochId), discard()),
    } as unknown as Crypto;
    return { deps: { crypto, log: (e: { event: string }) => void logged.push(e.event) }, discarded, logged };
  };

  it("gives what was built, and keeps the key", async () => {
    const { deps, discarded } = fake();

    await expect(withNewEpoch(deps, async (epochId) => [epochId])).resolves.toEqual(["made-up-epoch"]);

    expect(discarded).toEqual([]);
  });

  it("discards the key when nothing was built", async () => {
    const { deps, discarded } = fake();

    await expect(withNewEpoch(deps, async () => null)).resolves.toBeNull();

    expect(discarded).toEqual(["made-up-epoch"]);
  });

  it.each([
    ["throws", () => Promise.reject(new Error("why it stopped"))],
    ["builds nothing", async () => null],
  ])("is not stopped by a discard that fails, when the build %s", async (how, build) => {
    const { deps, discarded, logged } = fake(() => Promise.reject(new Error("no write")));

    const outcome = await withNewEpoch(deps, build).then(String, (error: Error) => error.message);

    expect(outcome).toBe(how === "throws" ? "why it stopped" : "null");
    expect(discarded).toEqual(["made-up-epoch"]);
    expect(logged).toEqual(["epoch-key-kept"]);
  });
});
