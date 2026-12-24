import { writeFile } from "node:fs/promises";
import { describe, expect, it, vi } from "vitest";
import { createNobleCrypto } from "../../src/adapters/crypto-noble/index.ts";
import { createSystemClock } from "../../src/adapters/clock-system/index.ts";
import { createSqliteStore } from "../../src/adapters/sqlite/index.ts";
import { acquireProcessLock } from "../../src/adapters/sqlite/process-lock.ts";
import { applyOpsInTx } from "../../src/app/apply-ops.ts";
import { buildTrustOp } from "../../src/app/trust-ops.ts";
import { runDevice } from "../../src/cli/commands/device.ts";
import { createRelaySetup, listDevicesAt } from "../../src/cli/wire.ts";
import { loadOrCreateDeviceIdentity } from "../../src/home/identity.ts";
import type { FactaPaths } from "../../src/home/paths.ts";
import { DaemonConnectionClosedError } from "../../src/ipc/client.ts";
import { terminal } from "../support/pairing-terminal.ts";
import { useRelays } from "../support/relay.ts";
import { enrollIn, startGroupIn, useSyncHomes } from "../support/sync-homes.ts";

/* `facta device remove`, run in this process, with and without a daemon on the home. */

/** While set, the daemon's answer to a removal is lost on its way back. */
const lose = vi.hoisted(() => ({ answer: false }));

vi.mock("../../src/cli/daemon-probe.ts", async (original) => {
  const real = await original<typeof import("../../src/cli/daemon-probe.ts")>();
  return {
    ...real,
    openDaemon: async (...args: Parameters<typeof real.openDaemon>) => {
      const client = await real.openDaemon(...args);
      if (client === null || !lose.answer) return client;
      return {
        daemonVersion: client.daemonVersion,
        close: () => client.close(),
        call: async (...call: Parameters<typeof client.call>) => {
          await client.call(...call);
          throw new DaemonConnectionClosedError();
        },
      };
    },
  };
});

const DONE = (name: string): string[] => [
  `Removed ${name}. It cannot read anything written from now on. What it already pulled stays readable on it.`,
  "A device that has not synced since may still write with the old key until it does.",
];

/** A DeviceAdd under any name, in the host's log. */
async function addNamed(host: FactaPaths, peer: FactaPaths, name: string): Promise<void> {
  const { deviceId, syncGroupId } = await loadOrCreateDeviceIdentity(host);
  const { kemPublicKey } = createNobleCrypto({ factaHome: peer.home }).device();
  const key = (await loadOrCreateDeviceIdentity(peer)).deviceId;
  const store = await createSqliteStore({ path: host.db });
  try {
    const deps = { store, clock: createSystemClock(), deviceId, syncGroupId };
    const op = await buildTrustOp(deps, { type: "device-add/v1", key, kemPublicKey, name });
    await store.transact((tx) => applyOpsInTx(tx, [op]));
  } finally {
    await store.close();
  }
}

describe("facta device remove", { timeout: 60_000 }, () => {
  const relays = useRelays();
  const { home, daemon } = useSyncHomes();

  /** A with a registered group, and one more device called "desktop". */
  async function group(config?: object) {
    const { url } = await relays();
    const settings = { relay: { url }, sync: { mode: "manual" } };
    const [a, b] = [await home(settings), await home(settings)];
    await startGroupIn(a);
    await createRelaySetup(a, url).register();
    const { deviceId } = await loadOrCreateDeviceIdentity(b);
    await enrollIn(a, b);
    if (config !== undefined) await writeFile(a.config, JSON.stringify(config));
    return { a, b, deviceId };
  }

  const statusOf = async (a: FactaPaths, deviceId: string) =>
    (await listDevicesAt(a)).find((row) => row.deviceId === deviceId)?.status;

  async function run(a: FactaPaths, args: readonly string[], answer: string | null = "y") {
    const screen = terminal(a, true, async () => answer);
    const exit = await runDevice(args, screen.io);
    return { exit, out: screen.out, err: screen.err, questions: screen.questions };
  }

  describe.each([
    ["without a daemon", false],
    ["with a daemon", true],
  ])("%s", (_name, withDaemon) => {
    async function setup(config?: object) {
      const made = await group(config);
      if (withDaemon) await daemon(made.a);
      return made;
    }

    it("asks, removes and says what that does", async () => {
      const { a, deviceId } = await setup();

      const done = await run(a, ["remove", "desktop"]);

      expect(done).toEqual({
        exit: 0,
        out: DONE("desktop"),
        err: [],
        questions: [`Remove desktop (${deviceId.slice(0, 8)}) from the sync group? [y/N] `],
      });
      expect(await statusOf(a, deviceId)).toBe("removed");
    });

    it("takes the start of an id, and --yes skips the question", async () => {
      const { a, deviceId } = await setup();

      const done = await run(a, ["remove", deviceId.slice(0, 8), "--yes"]);

      expect(done).toMatchObject({ exit: 0, questions: [] });
      expect(await statusOf(a, deviceId)).toBe("removed");
    });

    it.each(["n", "", null])("changes nothing when the answer is %j", async (answer) => {
      const { a, deviceId } = await setup();

      const done = await run(a, ["remove", "desktop"], answer);

      expect(done).toMatchObject({ exit: 1, out: ["Nothing was changed."] });
      expect(await statusOf(a, deviceId)).toBe("trusted");
    });

    it("says that the relay does not know yet", async () => {
      const { a, deviceId } = await setup({});

      const done = await run(a, ["remove", "desktop", "--yes"]);

      expect(done).toMatchObject({ exit: 1, out: DONE("desktop") });
      expect(done.err).toEqual([
        'The relay does not know yet: no relay configured. Run "facta sync"; until then the removed device can still sync.',
      ]);
      expect(await statusOf(a, deviceId)).toBe("removed");
    });

    it("refuses the current device", async () => {
      const { a } = await setup();
      const current = (await listDevicesAt(a)).find((row) => row.current)!;

      const done = await run(a, ["remove", current.name, "--yes"]);

      expect(done).toMatchObject({
        exit: 1,
        err: ['facta device: This is the current device. Use "facta device reset" to give it a new identity.'],
      });
    });

    it("says that nothing matches", async () => {
      const { a } = await setup();
      expect(await run(a, ["remove", "phone"])).toMatchObject({
        exit: 1,
        err: ['No device of the group matches "phone". "facta device list" shows them.'],
      });
    });
  });

  it("lists the devices that share a name", async () => {
    const { a, deviceId } = await group();
    const c = await home();
    await loadOrCreateDeviceIdentity(c);
    await enrollIn(a, c);

    const done = await run(a, ["remove", "desktop"]);

    expect(done.exit).toBe(1);
    expect(done.err).toHaveLength(4);
    expect(done.err[0]).toBe('Several devices match "desktop":');
    expect(done.err[1]).toContain(deviceId.slice(0, 8));
    expect(done.err[3]).toBe("Use more of the id.");
    expect(done.questions).toEqual([]);
  });

  it("prints no control character of a name another device chose", async () => {
    const { a } = await group();
    const c = await home();
    await loadOrCreateDeviceIdentity(c);
    await addNamed(a, c, "evil\u001b[2Jname");

    const done = await run(a, ["remove", "evil\u001b[2Jname"]);

    const said = [...done.out, ...done.err, ...done.questions].join("\n");
    expect(said).toContain("evil [2Jname");
    expect(said).not.toContain("\u001b");
  });

  it("removes nothing while a join is unchecked", async () => {
    const { a, deviceId } = await group({ sync: { mode: "manual", pendingJoin: { resume: "auto" } } });

    const done = await run(a, ["remove", "desktop", "--yes"]);

    expect(done.exit).toBe(1);
    expect(done.err.join("\n")).toContain('run "facta sync"');
    expect(await statusOf(a, deviceId)).toBe("trusted");
  });

  it("does not run beside a daemon that is starting", async () => {
    const { a, deviceId } = await group();
    const lock = acquireProcessLock(a.lock);
    try {
      expect(await run(a, ["remove", "desktop", "--yes"])).toMatchObject({
        exit: 1,
        err: ["facta device: The Facta daemon is starting. Try again."],
      });
    } finally {
      lock.release();
    }
    expect(await statusOf(a, deviceId)).toBe("trusted");
  });

  it("says that the device may have been removed when the daemon's answer is lost", async () => {
    const { a, deviceId } = await group();
    await daemon(a);
    lose.answer = true;
    try {
      expect(await run(a, ["remove", "desktop", "--yes"])).toMatchObject({
        exit: 1,
        err: [
          "facta device: The connection to the daemon was lost: the device may have been removed. " +
            '"facta device list" shows whether it was.',
        ],
      });
    } finally {
      lose.answer = false;
    }
    expect(await statusOf(a, deviceId)).toBe("removed");
  });

  it.each([[["remove"]], [["remove", ""]], [["remove", "a", "b"]], [["remove", "a", "--force"]], [["list", "--yes"]]])(
    "is a usage error: %j",
    async (args) => {
      const a = await home();
      expect(await run(a, args)).toMatchObject({
        exit: 2,
        err: ["facta device: usage: facta device list | facta device remove <name|id-prefix> [--yes]"],
      });
    },
  );
});
