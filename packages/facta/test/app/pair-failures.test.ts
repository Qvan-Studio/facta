import { describe, expect, it } from "vitest";
import { pairJoiner } from "../../src/app/join.ts";
import { pairInitiator } from "../../src/app/pair.ts";
import type { PairSync } from "../../src/app/pairing-channel.ts";
import { TransportError, type Crypto, type PairingMailbox, type Transport } from "../../src/core/ports/index.ts";
import { reduceGroup } from "../../src/core/reduce/reduce-group.ts";
import { structureSchema } from "../../src/core/op/schemas.ts";
import type { Structure } from "../../src/core/op/types.ts";
import { testDeviceId } from "../support/ops.ts";
import { startGroup } from "./sync/replica.ts";
import { applyOpsInTx } from "../../src/app/apply-ops.ts";
import { buildTrustOp } from "../../src/app/trust-ops.ts";
import { relaySettings, RELAY_URL, rotate, runPairing, screen, until, usePairingWorld, type Side } from "./pairing-world.ts";

/* Pairing that is interrupted, times out, or meets a relay that fails: who ends up trusted. */

const opIds = async ({ replica }: Side) => (await replica.store.ops.since({}, 1000)).ops.map((op) => op.opId);
const PAIRED = { status: "paired" };

/** The mailbox with every written slot recorded. */
function recording(mailbox: PairingMailbox, written: string[]): PairingMailbox {
  return {
    ...mailbox,
    putSlot: (id, slot, body) => {
      written.push(slot);
      return mailbox.putSlot(id, slot, body);
    },
  };
}

const syncOf = (side: Side, change: Partial<PairSync>): PairSync => ({ ...side.deps().sync, ...change });

describe("a pairing that stops before the new device is added", () => {
  const world = usePairingWorld();

  it("does not add a joiner that gave up after sending its identity", async () => {
    const a = await world.host();
    const j = await world.side();
    const before = await opIds(a);
    const written: string[] = [];
    const stop = new AbortController();
    const late = screen(async () => {
      await until(() => written.includes("j-identity"));
      stop.abort();
      await until(() => written.includes("j-abort"));
      return true;
    });

    const run = await runPairing(a, j, {
      a: { mailbox: recording(a.deps().mailbox, written) },
      j: { mailbox: recording(j.deps().mailbox, written), signal: stop.signal },
      screenA: late,
    });

    expect(run.a).toEqual({ status: "aborted", reason: "cancelled" });
    expect(run.j).toEqual({ status: "aborted", reason: "cancelled" });
    expect(written).not.toContain("a-grant");
    expect(await opIds(a)).toEqual(before);
  });

  it("does not add the device when interrupted just before", async () => {
    const a = await world.host();
    const j = await world.side();
    const before = await opIds(a);
    const stop = new AbortController();
    const mailbox = a.deps().mailbox;
    let looks = 0;
    const interrupted: PairingMailbox = {
      ...mailbox,
      // The second look at `j-abort` after the identity is the one right before the DeviceAdd.
      getSlot: async (id, slot) => {
        const message = await mailbox.getSlot(id, slot);
        if (slot === "j-identity" && message !== null) looks = 1;
        else if (slot === "j-abort" && looks > 0 && (looks += 1) === 3) stop.abort();
        return message;
      },
    };

    const run = await runPairing(a, j, { a: { mailbox: interrupted, signal: stop.signal } });

    expect(run.a).toEqual({ status: "aborted", reason: "cancelled" });
    expect(await opIds(a)).toEqual(before);
  });

  it("does not add the device when the mailbox is about to expire", async () => {
    const a = await world.host();
    const j = await world.side();
    const before = await opIds(a);
    const slow = screen(async () => {
      a.replica.clock.advance(590_000);
      return true;
    });

    const run = await runPairing(a, j, { screenA: slow });

    expect(run.a).toEqual({ status: "aborted", reason: "timeout" });
    expect(await opIds(a)).toEqual(before);
  });

  it("does not add a device whose grant would not fit a mailbox slot, and says why", { timeout: 60_000 }, async () => {
    const a = await world.host();
    const j = await world.side();
    for (let i = 0; i < 32; i += 1) await rotate(a.replica, [a.replica]);
    const before = await opIds(a);
    const written: string[] = [];

    const pairing = runPairing(a, j, { a: { mailbox: recording(a.deps().mailbox, written) } });

    await expect(pairing).rejects.toThrow("too many key epochs");
    expect(written).not.toContain("a-grant");
    expect(await opIds(a)).toEqual(before);
  });
});

describe("a pairing that fails after the new device is added", () => {
  const world = usePairingWorld();

  it.each([
    ["the user interrupts", (_a: Side, stop: AbortController) => stop.abort()],
    ["the mailbox's time runs out", (a: Side) => a.replica.clock.advance(700_000)],
  ])("still sends the keys when %s during the push", async (_name, happen) => {
    const a = await world.host();
    const j = await world.side();
    const stop = new AbortController();
    const push = a.deps().sync.push;
    const sync = syncOf(a, { push: async () => (happen(a, stop), push()) });

    const run = await runPairing(a, j, { a: { sync, signal: stop.signal } });

    expect(run.a).toMatchObject(PAIRED);
    expect(run.j).toMatchObject(PAIRED);
  });

  it("says the device was added without keys, and pairing again gives it them", async () => {
    const a = await world.host();
    const j = await world.side();
    const sync = syncOf(a, {
      push: async () => {
        throw new TransportError("offline", "the relay could not be reached");
      },
    });

    await expect(runPairing(a, j, { a: { sync } })).rejects.toThrow("received no keys");
    expect(j.replica.crypto.group()).toBeNull();

    const again = await runPairing(a, j);
    expect(again.a).toMatchObject(PAIRED);
    expect(again.j).toMatchObject(PAIRED);
    expect(again.screenJ.lines).toEqual([]);
  });
});

describe("a DeviceAdd the relay refuses as a conflict", () => {
  const world = usePairingWorld();

  it("is not taken for an accepted one: no keys are sent", async () => {
    const a = await world.host();
    const j = await world.side();
    const written: string[] = [];
    const refusing: Transport = {
      ...a.replica.transport,
      pushHeaders: async (headers) => {
        throw new TransportError("conflict", "made up", 409, undefined, headers.at(-1)?.opId);
      },
    };
    const sync = syncOf(a, { push: () => a.replica.restart(refusing).push() });

    const pairing = runPairing(a, j, { a: { sync, mailbox: recording(a.deps().mailbox, written) } });

    await expect(pairing).rejects.toThrow("received no keys");
    expect(written).not.toContain("a-grant");
    expect(j.replica.crypto.group()).toBeNull();
  });
});

describe("a joiner whose own registration was cut short", () => {
  const world = usePairingWorld();

  it("is refused before anything is asked or written to the mailbox", async () => {
    const j = await world.side();
    await startGroup(j.replica);
    const real = j.replica.transport;
    const cut: Transport = {
      ...real,
      putBody: async () => {
        throw new TransportError("offline", "away");
      },
    };
    await expect(j.replica.restart(cut).registerGroup()).rejects.toThrow("away");
    expect(j.replica.crypto.pendingBootstrap()).not.toBeNull();
    const shown = screen();
    const written: string[] = [];
    const settings = relaySettings();

    const joining = pairJoiner(
      { ...j.deps(), mailbox: recording(j.deps().mailbox, written), deviceName: "d", relay: settings },
      shown.ui,
      { code: "0".repeat(26), relayUrl: RELAY_URL },
    );

    await expect(joining).rejects.toThrow("This device already belongs to a sync group.");
    expect(shown.questions).toEqual([]);
    expect(written).toEqual([]);
    expect(settings.saved).toEqual([]);
  });
});

describe("the joiner's first pull", () => {
  const world = usePairingWorld();
  const busy = () => new TransportError("rate-limited", "busy", 429, 1_000);

  it("is tried again after a transient error", async () => {
    const a = await world.host();
    const j = await world.side();
    const pull = j.deps().sync.pull;
    let failures = 2;
    const sync = syncOf(j, {
      pull: async () => {
        if (failures > 0) {
          failures -= 1;
          throw busy();
        }
        return pull();
      },
    });

    const run = await runPairing(a, j, { j: { sync } });

    expect(run.settings.resumed).toBe(1);
    expect(run.screenJ.lines).toEqual([]);
  });

  it.each([
    ["busy", busy],
    ["refusing for good", () => new TransportError("forbidden", "made up", 403)],
  ])("that keeps failing on a relay %s ends unchecked, not as a failed trust check", async (_name, error) => {
    const a = await world.host();
    const j = await world.side();
    let tries = 0;
    const sync = syncOf(j, {
      pull: async () => {
        tries += 1;
        throw error();
      },
    });

    const run = await runPairing(a, j, { j: { sync } });

    expect(tries).toBeGreaterThan(0);
    expect(run.a).toMatchObject(PAIRED);
    expect(run.j).toMatchObject({ status: "unchecked" });
    expect(run.settings.resumed).toBe(0);
    expect(run.screenJ.lines.join()).toContain('first sync failed');
    expect(run.screenJ.lines.join()).toContain('facta sync');
    expect(run.screenJ.lines.join()).not.toContain("does not show");
  });
});

/* A key epoch wraps to at most 63 devices and the recovery key. */

describe("a group that one key epoch cannot hold any more", () => {
  const world = usePairingWorld();

  async function commit({ replica }: Side, structure: Structure): Promise<void> {
    const { store, clock, deviceId } = replica;
    const deps = { store, clock, deviceId, syncGroupId: replica.syncGroupId() };
    const op = await buildTrustOp(deps, structure);
    await store.transact((tx) => applyOpsInTx(tx, [op]));
  }

  /** `count` more trusted devices, with made-up keys. */
  async function add(host: Side, count: number, prefix = "made-up"): Promise<void> {
    const { kemPublicKey } = host.replica.crypto.device();
    for (let i = 0; i < count; i++) {
      const key = testDeviceId(`${prefix} ${i}`);
      await commit(host, { type: "device-add/v1", key, kemPublicKey, name: `device ${i}` });
    }
  }

  const trusted = async ({ replica }: Side) =>
    reduceGroup(await replica.store.ops.groupOps(), replica.crypto.group()!.recovery.signPublicKey).trust.trusted;

  it("shows no code at 63 trusted devices, and says why", async () => {
    const a = await world.host();
    await add(a, 62);
    const shown = screen();

    await expect(pairInitiator(a.deps(), shown.ui)).rejects.toThrow("already has 63 devices");

    expect(shown.codes).toEqual([]);
  });

  it("adds nobody when the last place was taken during the pairing", async () => {
    const a = await world.host();
    const j = await world.side();
    await add(a, 61);
    const taken = screen(async () => {
      await add(a, 1, "quicker");
      return true;
    });

    await expect(runPairing(a, j, { screenA: taken })).rejects.toThrow("already has 63 devices");

    expect(await trusted(a)).not.toContain(j.replica.deviceId);
  });

  it("still completes a pull when it is larger already, and logs the key change it skips", async () => {
    const a = await world.host();
    await add(a, 64);
    await a.replica.sync.syncOnce();
    a.replica.clock.advance(1_000);
    await commit(a, { type: "device-remove/v1", key: testDeviceId("made-up 0") });
    const held = a.replica.crypto.epochIds();

    await a.replica.sync.syncOnce();
    await a.replica.sync.pull();

    expect(await trusted(a)).toHaveLength(64);
    expect(a.replica.logs).toContainEqual({ event: "rekey-skipped", why: "too-many-devices" });
    expect(a.replica.crypto.epochIds()).toEqual(held);
  });

  it("completes a pull when an epoch lacks more wraps than one KeyEpoch holds", async () => {
    const a = await world.host();
    await add(a, 65); // the first epoch is wrapped to none of them
    await a.replica.sync.syncOnce();

    await a.replica.sync.syncOnce();
    await a.replica.sync.pull();

    const made = (await a.replica.store.ops.groupOps()).filter((op) => op.structure.type === "key-epoch/v1");
    for (const { structure } of made) expect(structureSchema.safeParse(structure).success).toBe(true);
    expect(a.replica.logs).toContainEqual({ event: "rekey-skipped", why: "too-many-devices" });
  });
});
