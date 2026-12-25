import { describe, expect, it } from "vitest";
import type { Transport } from "../../../src/core/ports/index.ts";
import { CTX } from "../sync/replica.ts";
import { offline } from "../sync/world.ts";
import {
  contentOnRelay, converge, deleted, passDays, remember, retention, useDevices, versionTexts,
} from "./support.ts";

const TEXT = "Use pnpm in this repo";

/** B's push that stops at the first body: A pulls the header and can only hold the op. */
const headersOnly = (inner: Transport): Transport => ({ ...inner, putBody: () => Promise.reject(offline()) });

describe("expired content while a revival is only held", () => {
  const devices = useDevices();

  async function expiredWithHeldPin() {
    const { a, b } = await devices.pair();
    const id = await remember(a, TEXT);
    await converge(a, b);
    passDays(181, a, b);
    await a.memory.prune(CTX); // and A stays offline
    passDays(4, a, b);
    await b.memory.pin(CTX, { id, value: true });
    passDays(91, a, b);
    await expect(b.restart(headersOnly(b.transport)).push()).rejects.toThrow("made up outage");
    return { a, b, id };
  }

  it("sends no delete for it", async () => {
    const { a, b, id } = await expiredWithHeldPin();
    await retention(a).sweepExpired(); // before A has seen the header
    await a.sync.syncOnce();
    expect((await a.store.sync.pending()).map((p) => p.reason.kind)).toEqual(["awaiting-body"]);
    expect(deleted(a)).toEqual([]);
    expect(await contentOnRelay(a, id)).toBe("ok");
    await converge(b, a);
    expect((await a.store.memories.get(id))?.status).toBe("live");
  });

  it("does not drop it locally either", async () => {
    const { a, b, id } = await expiredWithHeldPin();
    await a.sync.pull();
    expect((await retention(a).sweepExpired()).contentDropped).toBe(0);
    expect(await versionTexts(a, id)).toEqual([TEXT]);
    await converge(b, a);
    expect(await versionTexts(a, id)).toEqual([TEXT]);
  });

  it("is not held back by an op older than the Expire's cutoff", async () => {
    const { a, b } = await devices.pair();
    const id = await remember(a, TEXT);
    await converge(a, b);
    await remember(b, "Deploy with docker");
    await expect(b.restart(headersOnly(b.transport)).push()).rejects.toThrow("made up outage");
    passDays(181, a, b);
    await a.memory.prune(CTX);
    await a.sync.syncOnce();
    expect(await a.store.sync.pending()).toHaveLength(1);
    passDays(91, a, b);
    expect((await retention(a).sweepExpired()).contentDropped).toBe(1);
    await a.sync.syncOnce();
    expect(deleted(a)).toEqual([id]);
  });
});
