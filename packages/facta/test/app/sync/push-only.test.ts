import { describe, expect, it } from "vitest";
import { buildOp } from "../../../src/app/build-op.ts";
import { commitOps } from "../../../src/app/commit.ts";
import { applySealed, sealWith } from "../../../src/app/sealed-trust-op.ts";
import { pushOnly } from "../../../src/app/sync/push.ts";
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
