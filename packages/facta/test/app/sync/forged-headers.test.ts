import { join } from "node:path";
import { headerSigningInput, type OpHeader, type UnsignedOpHeader } from "@qvan-studio/facta-protocol";
import { describe, expect, it, vi } from "vitest";
import { createSqliteStore } from "../../../src/adapters/sqlite/index.ts";
import type { Transport } from "../../../src/core/ports/index.ts";
import { makeKey } from "../../contract/transport-world.ts";
import { hlcAt } from "../../support/ops.ts";
import { enroll, heads, START, type OpenStore, type Replica } from "./replica.ts";
import { held, OP, TEN_MINUTES, useWorld, write } from "./world.ts";

/* A hostile relay answers a pull with headers it made up, or got signed by a key with no say. */

const YEAR = 365 * 86_400_000;

const stores: readonly (readonly [string, OpenStore | undefined])[] = [
  ["memory", undefined],
  ["SQLite", (dir) => createSqliteStore({ path: join(dir, "facta.db") })],
];

type Forged = Partial<UnsignedOpHeader> & Pick<UnsignedOpHeader, "deviceId" | "syncGroupId">;

const unsigned = (fields: Forged): UnsignedOpHeader => ({
  v: 1,
  opId: OP,
  hlc: hlcAt(START + YEAR),
  structureHash: "A".repeat(43),
  contentHash: "A".repeat(43),
  ...fields,
});

/** Signed by a key nobody added. Only a trust header may name a signer other than its author. */
function byStranger(fields: Forged, key = makeKey()): OpHeader {
  const header = unsigned({ ...(fields.trustType === undefined ? {} : { signerKey: key.publicKey }), ...fields });
  return { ...header, signature: key.sign(headerSigningInput(header)) };
}

/** Signed by an enrolled device's own key. */
const byPeer = (peer: Replica, fields: Forged): OpHeader => peer.crypto.signHeader(unsigned({ signerKey: peer.deviceId, ...fields }));

const serving = (on: Replica, headers: readonly OpHeader[]): Transport => ({
  ...on.transport,
  pullHeaders: async () => ({ headers, more: false }),
});

describe.each(stores)("headers a hostile relay forges (%s store)", (_name, openStore) => {
  const world = useWorld(openStore);

  /** A writes after the forgery; an honest relay must still deliver it to B. */
  async function stillReceives(a: Replica, b: Replica): Promise<void> {
    const id = await write(a);
    await a.sync.push();
    await b.sync.pull();
    expect((await heads(b)).map((h) => h.id)).toContain(id);
  }

  it.each(["device-remove", "device-add"] as const)("is not hidden from a device by a stranger's %s header", async (trustType) => {
    const { a, b } = await world.pair();
    const before = await b.store.sync.pullFrontier();
    const header = byStranger({ deviceId: a.deviceId, syncGroupId: a.syncGroupId(), trustType, subjectKey: a.deviceId });
    await b.restart(serving(b, [header])).pull();
    expect(await b.store.sync.pullFrontier()).toEqual(before);
    await stillReceives(a, b);
  });

  it.each(["device-remove", "device-add"] as const)("is not hidden from a device by a trusted peer's %s header", async (trustType) => {
    const { a, b } = await world.pair();
    const c = await world.replica();
    await enroll(a, c);
    await b.sync.pull();
    const before = await b.store.sync.pullFrontier();
    const header = byPeer(c, { deviceId: a.deviceId, syncGroupId: a.syncGroupId(), trustType, subjectKey: a.deviceId });
    await b.restart(serving(b, [header])).pull();
    expect(await b.store.sync.pullFrontier()).toEqual(before);
    await stillReceives(a, b);
  });

  it("is not hidden from a device by a far-future header under an opId already stored", async () => {
    const { a, b } = await world.pair();
    const id = await write(a);
    await a.sync.push();
    await b.sync.pull();
    const before = await b.store.sync.pullFrontier();
    const header = byStranger({ opId: id, deviceId: a.deviceId, syncGroupId: a.syncGroupId() });
    await b.restart(serving(b, [header])).pull();
    expect(await b.store.sync.pullFrontier()).toEqual(before);
    await stillReceives(a, b);
  });

  describe("a stranger's header under a genuine op's id, in the same page", () => {
    async function genuine(a: Replica, b: Replica): Promise<OpHeader> {
      const id = await write(a);
      await a.sync.push();
      const page = await b.transport.pullHeaders(await b.store.sync.pullFrontier(), 10);
      return page.headers.find((h) => h.opId === id) as OpHeader;
    }
    const impostor = (a: Replica, opId: string, extra: Partial<UnsignedOpHeader> = {}): OpHeader => {
      const key = makeKey();
      return byStranger({ opId, deviceId: key.publicKey, syncGroupId: a.syncGroupId(), hlc: hlcAt(START), ...extra }, key);
    };
    const trust = { trustType: "device-remove", subjectKey: "A".repeat(43) } as const;

    it.each([
      ["before it", true, {}],
      ["after it", false, {}],
      ["before it, as a trust header", true, trust],
      ["after it, as a trust header", false, trust],
    ] as const)("does not block the genuine one: %s", async (_case, first, extra) => {
      const { a, b } = await world.pair();
      const real = await genuine(a, b);
      const fake = impostor(a, real.opId, extra);
      await b.restart(serving(b, first ? [fake, real] : [real, fake])).pull();
      expect((await heads(b)).map((h) => h.id)).toEqual([real.opId]);
      expect(await held(b)).toEqual([]);
    });

    it("does not take the place of a held genuine one", async () => {
      const { a, b } = await world.pair();
      a.clock.advance(TEN_MINUTES);
      const real = await genuine(a, b);
      await b.restart(serving(b, [real, impostor(a, real.opId, trust)])).pull();
      expect(await held(b)).toEqual([[real.opId, "clock-ahead"]]);
      b.clock.advance(TEN_MINUTES);
      await b.sync.pull();
      expect((await heads(b)).map((h) => h.id)).toEqual([real.opId]);
    });
  });
});

describe("screening a large page", () => {
  const world = useWorld();

  it("gives the event loop a turn at least every 25 headers", async () => {
    const { a, b } = await world.pair();
    const page = Array.from({ length: 120 }, (_, i) =>
      byStranger({ opId: `0194f7c2-0000-7000-8000-${String(i).padStart(12, "0")}`, deviceId: a.deviceId, syncGroupId: a.syncGroupId() }),
    );
    const verify = vi.spyOn(b.crypto, "verifyHeader");
    const atTurns = [0];
    let running = true;
    const tick = (): void => {
      atTurns.push(verify.mock.calls.length);
      if (running) setImmediate(tick);
    };
    setImmediate(tick);
    await b.restart(serving(b, page)).pull();
    running = false;
    atTurns.push(verify.mock.calls.length);
    const longest = Math.max(...atTurns.slice(1).map((count, i) => count - (atTurns[i] as number)));
    expect(verify).toHaveBeenCalledTimes(120);
    expect(longest).toBeLessThanOrEqual(25);
  });
});
