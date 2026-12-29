import { describe, expect, it } from "vitest";
import { buildOp } from "../../../src/app/build-op.ts";
import { commitOps } from "../../../src/app/commit.ts";
import { applySealed, sealWith } from "../../../src/app/sealed-trust-op.ts";
import { pushOnly, pushTogether } from "../../../src/app/sync/push.ts";
import { TransportError } from "../../../src/core/ports/index.ts";
import { TEST_PHRASE } from "../../adapters/crypto-noble/support.ts";
import { useWorld, write } from "./world.ts";

/* One op alone: a DeviceAdd that must be on the relay before anything else its device sends. */

describe("pushOnly", () => {
  const world = useWorld();

  async function waiting() {
    const { a } = await world.pair();
    await write(a);
    const peer = await world.replica();
    const appDeps = { clock: a.clock, device: { deviceId: a.deviceId, syncGroupId: a.syncGroupId() } };
    const structure = {
      type: "device-add/v1" as const,
      key: peer.deviceId,
      kemPublicKey: peer.crypto.device().kemPublicKey,
      name: "new",
    };
    const op = buildOp(appDeps, structure, null);
    await commitOps(a.store, [op]);
    return { a, op };
  }

  it("sends that entry's header and bodies and nothing else", async () => {
    const { a, op } = await waiting();
    const pushed: string[][] = [];
    const transport = {
      ...a.transport,
      pushHeaders: (headers: Parameters<typeof a.transport.pushHeaders>[0]) => {
        pushed.push(headers.map((h) => h.opId));
        return a.transport.pushHeaders(headers);
      },
    };

    await pushOnly(a.deps(transport), op.opId);
    await pushOnly(a.deps(transport), op.opId);

    expect(pushed).toEqual([[op.opId]]);
    expect((await a.transport.getBody(op.opId, "structure")).kind).toBe("ok");
    expect(await a.store.sync.outboxCount(a.deviceId)).toBe(1); // the memory still waits
  });

  it("throws the relay's refusal, also for an op another key signed, and records nothing", async () => {
    const { a } = await waiting();
    const session = a.crypto.recovery.open(TEST_PHRASE);
    const built = buildOp({ clock: a.clock, device: { deviceId: a.deviceId, syncGroupId: a.syncGroupId() } }, {
      type: "device-remove/v1",
      key: a.deviceId,
    }, null);
    const op = { ...built, signerKey: session.publicKeys.signPublicKey };
    const envelope = sealWith(a.crypto, a.syncGroupId(), op, (unsigned) => a.crypto.signHeader(unsigned, session));
    await a.store.transact((tx) => applySealed(tx, op, envelope));
    const refusing = {
      ...a.transport,
      pushHeaders: () => Promise.reject(new TransportError("forbidden", "made up", 403, undefined, op.opId)),
    };

    await expect(pushOnly(a.deps(refusing), op.opId)).rejects.toMatchObject({ kind: "forbidden" });

    expect(a.crypto.verifyHeader(envelope.header)).toBe(true);
    expect(envelope.header.signerKey).toBe(session.publicKeys.signPublicKey);
    expect(await a.store.sync.rejected(5)).toEqual([]);
    expect((await a.store.sync.envelope(op.opId))?.header).toEqual(envelope.header);
  });
});

describe("pushTogether", () => {
  const world = useWorld();

  it("sends nothing, and changes nothing, when an older op of the device is still unsent", async () => {
    const { a } = await world.pair();
    const older = await write(a, "Written before");
    const named = [await write(a, "Named, first"), await write(a, "Named, second")];
    const pushed: unknown[] = [];
    const transport = {
      ...a.transport,
      pushHeaders: (headers: Parameters<typeof a.transport.pushHeaders>[0]) => {
        pushed.push(headers);
        return a.transport.pushHeaders(headers);
      },
    };
    const before = await a.store.sync.outbox(a.deviceId, 10);

    await expect(pushTogether(a.deps(transport), named)).rejects.toMatchObject({
      kind: "out-of-order",
      message: "older changes of this device are still waiting to be sent",
    });

    expect(before.map((entry) => entry.opId)).toEqual([older, ...named]);
    expect(await a.store.sync.outbox(a.deviceId, 10)).toEqual(before);
    expect(pushed).toEqual([]);
  });

  it("sends the named ops when what is older has its header on the relay", async () => {
    const { a } = await world.pair();
    const older = await write(a, "Written before");
    const named = await write(a, "Named");
    await pushTogether(a.deps(), [older]);

    await pushTogether(a.deps(), [named]);

    const waiting = await a.store.sync.outbox(a.deviceId, 10);
    expect(waiting.map((entry) => entry.state)).toEqual(["headers-pushed", "headers-pushed"]);
  });
});
