import { describe, expect, it } from "vitest";
import { rotateRecovery, type Rotation } from "../../../src/app/recovery-rotate.ts";
import { TransportError, type Transport } from "../../../src/core/ports/index.ts";
import { contentOnRelay } from "../../app/retention/support.ts";
import { memoryOf } from "../../app/command-parts.ts";
import { CTX, type Replica } from "../../app/sync/replica.ts";
import { useRelays } from "../../support/relay.ts";
import { useTempDirs } from "../../support/temp-dir.ts";
import { useNearlyFull } from "./full-relay.ts";
import { connectTo, partsOver, realGroup, remember, restore, serviceOver, textsOn, type Over } from "./real-group.ts";

/* A rotation that cannot get everything onto the relay must leave a phrase that restores. */

const LONG = "x".repeat(4000);

describe("recovery rotate that the relay cuts off, over the real relay", { timeout: 60_000 }, () => {
  const relays = useRelays();
  const nearlyFull = useNearlyFull();
  const tempDir = useTempDirs();

  /** One device with one long memory on the relay. */
  async function alone() {
    const relay = await relays();
    const made = await realGroup(relay.url, tempDir, 1);
    const [a] = made.devices as [Replica];
    const id = await remember(a, LONG);
    await a.sync.syncOnce();
    a.clock.setWallMs(Date.now() + 1_000);
    return { a, id, relay, old: made.phrase, replica: made.replica };
  }

  /** The rotation's outcome, or the error it gave up with, and the phrase it showed. */
  async function rotate(a: Replica, over: Over) {
    const phrase = a.crypto.recovery.generatePhrase();
    const session = a.crypto.recovery.open(phrase);
    try {
      const outcome: Rotation | Error = await rotateRecovery(partsOver(a, over), session).catch((e: Error) => e);
      return { phrase, outcome };
    } finally {
      session.dispose();
    }
  }

  async function restores(phrase: string, replica: () => Promise<Replica>, url: string): Promise<string[] | null> {
    const on = await replica();
    on.clock.setWallMs(Date.now() + 5_000);
    try {
      await restore(on, phrase, { url });
    } catch (error) {
      // Enrolled and pulled: in a full group only what it then has to send does not fit.
      if (!(error as Error).message.includes("This device is in the group")) return null;
    }
    return (await textsOn(on)) as string[];
  }

  it.each([0, 1_000, 3_000, 5_000, 8_000, 20_000])("leaves a phrase that restores, with %i bytes of room", async (left) => {
    const { a, relay, old, replica } = await alone();
    const url = await nearlyFull(relay.dataDir, left);

    const { phrase, outcome } = await rotate(a, { url });

    // The one the command says is in force is the one that restores.
    const inForce = !(outcome instanceof Error) && outcome.inForce;
    expect(await restores(inForce ? phrase : old, replica, url)).toEqual([LONG]);
  });

  it("refuses while the relay has no room for what already waits", async () => {
    const { a, relay } = await alone();
    const url = await nearlyFull(relay.dataDir, 3_000);
    await remember(a, "y".repeat(4000));

    const { outcome } = await rotate(a, { url });

    expect((outcome as Error).message).toContain("This rotation did not happen");
    expect((outcome as Error).message).toContain("Forget");
    const waiting = await a.store.sync.outbox(a.deviceId, 10);
    expect(waiting.map((entry) => entry.op.structure.type)).toEqual(["remember/v1"]);
  });

  /*
   * Only with nothing waiting and no sync between the rotation and the Forget. A rotation takes a few
   * KB of room and a Forget has no reserve. Measured with one sync in between: the Forget never left
   * with 1,000 to 1,750 bytes of room, with 2,500 to 7,000 or with 10,000; it did with 2,000 and 8,000.
   */
  it.each([1_500, 8_000])("does not hold a Forget back, with %i bytes of room", async (left) => {
    const { a, id, relay } = await alone();
    const url = await nearlyFull(relay.dataDir, left);
    await rotate(a, { url });

    await memoryOf(a).forget(CTX, { id });
    for (let cycle = 0; cycle < 2; cycle++) await serviceOver(a, { url }).syncOnce().catch(() => undefined);

    const transport = connectTo(url)({ deviceId: a.deviceId, syncGroupId: a.syncGroupId(), crypto: a.crypto });
    expect(await contentOnRelay({ ...a, transport } as never, id)).toBe("gone");
  });

  it("sends the Forget's header past a rotation whose bodies do not fit", async () => {
    const { a, id, relay } = await alone();
    const url = await nearlyFull(relay.dataDir, 5_000);
    const { outcome } = await rotate(a, { url });
    expect(outcome).toMatchObject({ inForce: true });

    await memoryOf(a).forget(CTX, { id });
    await serviceOver(a, { url }).syncOnce().catch(() => undefined);

    const waiting = await a.store.sync.outbox(a.deviceId, 10);
    expect(waiting.find((entry) => entry.op.structure.type === "forget/v1")?.state).not.toBe("unsealed");
  });

  type Answer = "full" | "lost" | "gone" | "pass";

  /** Answers the requests that hold the RecoveryRotate in turn; the last of `answers` stays. */
  const answering = (answers: readonly Answer[]) => {
    let asked = 0;
    return (real: Transport): Transport => ({
      ...real,
      pushHeaders: async (headers) => {
        if (!headers.some((header) => header.trustType === "recovery-rotate")) return real.pushHeaders(headers);
        const answer = answers[Math.min(asked++, answers.length - 1)];
        if (answer === "full") throw new TransportError("over-quota", "made up refusal");
        if (answer === "gone") throw new TransportError("offline", "made up outage");
        const result = await real.pushHeaders(headers);
        if (answer === "lost") throw new TransportError("offline", "made up outage");
        return result;
      },
    });
  };

  it("keeps a rotation the relay stored on the retry, whose answer was lost", async () => {
    const { a, relay, old, replica } = await alone();

    const { phrase, outcome } = await rotate(a, { url: relay.url, spy: answering(["full", "lost", "pass"]) });

    expect(outcome).toEqual({ inForce: true, notSent: null });
    expect(await restores(phrase, replica, relay.url)).toEqual([LONG]);
    expect(await restores(old, replica, relay.url)).toBeNull();
  });

  it("reports a rotation the relay takes when asked again as in force", async () => {
    const { a, relay, old, replica } = await alone();

    const { phrase, outcome } = await rotate(a, { url: relay.url, spy: answering(["full", "full", "pass"]) });

    expect(outcome).toEqual({ inForce: true, notSent: null });
    expect(await restores(phrase, replica, relay.url)).toEqual([LONG]);
    expect(await restores(old, replica, relay.url)).toBeNull();
  });

  it.each([
    ["has it", ["full", "lost", "gone"]],
    ["has none of it", ["full", "gone"]],
  ] as const)("takes nothing back when it cannot ask again, and the relay %s", async (_, answers) => {
    const { a, relay, old, replica } = await alone();

    const { phrase, outcome } = await rotate(a, { url: relay.url, spy: answering(answers) });

    expect(outcome).toEqual({ inForce: false, notSent: "made up outage" });
    await serviceOver(a, { url: relay.url }).syncOnce();
    expect(await restores(phrase, replica, relay.url)).toEqual([LONG]);
    expect(await restores(old, replica, relay.url)).toBeNull();
  });

  /**
   * The first push is offline, so a backlog still waits when the wraps are made. Once the rotation
   * exists, a header sent alone is lost too: that ends the removals before they reach the rotation.
   * `passed` gets the older ops that a request with the RecoveryRotate went ahead of.
   */
  const pastBacklog = (a: Replica, passed: string[]) => {
    let first = true;
    return (real: Transport): Transport => ({
      ...real,
      pushHeaders: async (headers) => {
        const made = (await a.store.ops.groupOps()).some((op) => op.structure.type === "recovery-rotate/v1");
        if (first || (made && headers.length === 1)) {
          first = false;
          throw new TransportError("offline", "made up outage");
        }
        const rotation = headers.find((header) => header.trustType === "recovery-rotate");
        if (rotation !== undefined) {
          const sent = new Set(headers.map((header) => header.opId));
          const waiting = await a.store.sync.outbox(a.deviceId, 500);
          const older = waiting.filter((e) => e.state !== "headers-pushed" && !sent.has(e.opId) && e.op.hlc < rotation.hlc);
          passed.push(...older.map((entry) => entry.opId));
        }
        return real.pushHeaders(headers);
      },
    });
  };

  it("never sends the rotation past older ops that are still unsent", async () => {
    const { a, relay, old, replica } = await alone();
    const backlog = Array.from({ length: 40 }, (_, i) => `Made-up backlog note ${i}`);
    for (const text of backlog) await remember(a, text);
    const url = await nearlyFull(relay.dataDir, 10_000);
    const passed: string[] = [];

    const { phrase, outcome } = await rotate(a, { url, spy: pastBacklog(a, passed) });

    expect.soft(passed).toEqual([]);
    expect.soft(outcome).toEqual({ inForce: false, notSent: "older changes of this device are still waiting to be sent" });
    // The relay has room again.
    const synced = await serviceOver(a, { url: relay.url })
      .syncOnce()
      .then(() => "synced", (error: Error) => error.message);
    expect.soft(synced).toBe("synced");
    expect.soft(await a.store.sync.outboxCount(a.deviceId)).toBe(0);
    expect(await restores(phrase, replica, relay.url)).toEqual([LONG, ...backlog].sort());
    expect(await restores(old, replica, relay.url)).toBeNull();
  });

  it("keeps the old phrase in force when no body arrives", async () => {
    const { a, relay, old, replica } = await alone();
    const spy = (real: Transport): Transport => ({
      ...real,
      putBody: () => Promise.reject(new TransportError("offline", "made up outage")),
    });

    const { outcome } = await rotate(a, { url: relay.url, spy });

    expect(outcome).toBeInstanceOf(Error);
    expect((outcome as Error).message).toContain("This rotation did not happen");
    expect(await restores(old, replica, relay.url)).toEqual([LONG]);
  });
});
