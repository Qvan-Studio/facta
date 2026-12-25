import { describe, expect, it } from "vitest";
import { buildTrustOp } from "../../../src/app/trust-ops.ts";
import { applyOpsInTx } from "../../../src/app/apply-ops.ts";
import { TransportError, type BodyPart, type Transport } from "../../../src/core/ports/index.ts";
import { enroll, START, type Replica } from "./replica.ts";
import { held, rejected, useWorld } from "./world.ts";

/*
 * A trust op says everything in its structure part. The relay's reserve for a full group covers
 * no content, so a removal must travel and apply without it.
 */

describe("the content part of a trust op", () => {
  const world = useWorld();

  /** A, B and C in a group; A has removed C and not pushed yet. */
  async function removal() {
    const { a, b } = await world.pair();
    const c = await world.replica();
    await enroll(a, c);
    await b.sync.pull();
    a.clock.setWallMs(START + 1_000);
    const deps = { store: a.store, clock: a.clock, deviceId: a.deviceId, syncGroupId: a.syncGroupId() };
    const op = await buildTrustOp(deps, { type: "device-remove/v1", key: c.deviceId });
    await a.store.transact((tx) => applyOpsInTx(tx, [op]));
    return { a, b, opId: op.opId };
  }

  /** `a`'s transport, answering every content put with `content`. */
  const withContent = (a: Replica, content: (opId: string) => Promise<void>): Transport => ({
    ...a.transport,
    putBody: (opId, part, bytes) => (part === "content" ? content(opId) : a.transport.putBody(opId, part, bytes)),
  });

  const stateOf = async (on: Replica, opId: string): Promise<boolean> =>
    (await on.store.sync.outbox(on.deviceId, 200)).some((entry) => entry.opId === opId);

  it("is not asked for: a removal whose content is missing on the relay applies, and nothing is recorded as gone", async () => {
    const { a, b, opId } = await removal();
    await a.restart(withContent(a, async () => undefined)).push();
    const asked: BodyPart[] = [];
    const spy: Transport = {
      ...b.transport,
      getBody: (id, part) => (id === opId ? (asked.push(part), b.transport.getBody(id, part)) : b.transport.getBody(id, part)),
    };

    await b.restart(spy).syncOnce();

    expect(await b.store.ops.header(opId)).not.toBeNull();
    expect(asked).toEqual(["structure"]);
    expect(await held(b)).toEqual([]);
    expect(await rejected(b)).toEqual([]);
    expect(await b.store.sync.contentGone()).toEqual([]);
  });

  it("is given up when a full group refuses it: the op is complete", async () => {
    const { a, opId } = await removal();
    const full = withContent(a, async () => {
      throw new TransportError("over-quota", "made up refusal");
    });

    await expect(a.restart(full).push()).resolves.toMatchObject({ conflicts: 0 });

    expect(await stateOf(a, opId)).toBe(false);
  });
});
