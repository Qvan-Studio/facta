import { describe, expect, it } from "vitest";
import { createSyncService } from "../../../src/app/sync/index.ts";
import { TransportError, type Store, type Transport } from "../../../src/core/ports/index.ts";
import { CTX } from "../sync/replica.ts";
import { offline } from "../sync/world.ts";
import { contentOnRelay, converge, deleted, passDays, remember, retention, useDevices, versionTexts, type Device } from "./support.ts";

const TEXT = "Use pnpm in this repo";
const stateOf = async (on: Device, id: string) =>
  (await on.store.sync.outbox(on.deviceId, 100)).find((entry) => entry.opId === id)?.state ?? "complete";

/** A push that stops at the first body: headers are on the relay, parts are not. */
const headersOnly = (on: Device): Transport => ({ ...on.transport, putBody: () => Promise.reject(offline()) });

describe("forget before the content was uploaded", () => {
  const devices = useDevices();

  it("never uploads the content, and a reader gets gone rather than missing", async () => {
    const { a, b } = await devices.pair();
    const id = await remember(a, TEXT);
    await expect(a.restart(headersOnly(a)).push()).rejects.toThrow("made up outage");
    expect(await stateOf(a, id)).toBe("headers-pushed");
    await a.memory.forget(CTX, { id });
    expect((await a.store.sync.envelope(id))?.contentCiphertext).toBeNull();

    await a.sync.syncOnce();
    expect(a.calls.log).not.toContain(`put:${id}:content`);
    expect(a.calls.log).toContain(`put:${id}:structure`);
    expect(await stateOf(a, id)).toBe("complete");
    expect(await contentOnRelay(b, id)).toBe("gone");
    await b.sync.pull();
    expect(await versionTexts(b, id)).toEqual([null]);
  });

  it("sends no delete while the Forget itself cannot reach the relay, also in a full group", async () => {
    const { a } = await devices.pair();
    const id = await remember(a, TEXT);
    await expect(a.restart(headersOnly(a)).push()).rejects.toThrow("made up outage");
    await a.memory.forget(CTX, { id });
    const forgetId = (await a.store.sync.outbox(a.deviceId, 100)).find((e) => e.opId !== id)!.opId;
    const full = (): Promise<never> => Promise.reject(new TransportError("over-quota", "made up: full"));
    await expect(a.restart({ ...a.transport, pushHeaders: full }).syncOnce()).rejects.toThrow("made up: full");
    expect(deleted(a)).toEqual([]);
    expect(await a.store.sync.relayDeletesQueued()).toBe(1);

    await a.sync.push();
    const reason = a.calls.log.indexOf(`put:${forgetId}:content`);
    expect(reason).toBeGreaterThanOrEqual(0);
    expect(a.calls.log.indexOf(`delete:${id}`)).toBeGreaterThan(reason);
  });

  it("does not upload content forgotten after the outbox was read", async () => {
    const { a } = await devices.pair();
    const id = await remember(a, TEXT);
    const forgetting: Transport = {
      ...a.transport,
      putBody: async (opId, part, bytes) => {
        // Between the headers and this op's content: the structure upload is where the Forget lands.
        if (opId === id && part === "structure") await a.memory.forget(CTX, { id });
        await a.transport.putBody(opId, part, bytes);
      },
    };
    await a.restart(forgetting).push();
    expect(a.calls.log).not.toContain(`put:${id}:content`);
  });

  it("marks an upload the relay answers `gone` as complete and does not retry it", async () => {
    const { a } = await devices.pair();
    const id = await remember(a, TEXT);
    const gone: Transport = {
      ...a.transport,
      putBody: (opId, part, bytes) =>
        part === "content" ? Promise.reject(new TransportError("gone", "made up")) : a.transport.putBody(opId, part, bytes),
    };
    await a.restart(gone).push();
    expect(await stateOf(a, id)).toBe("complete");
    expect(await versionTexts(a, id)).toEqual([TEXT]);
  });

  it("keeps no sealed copy of content forgotten between the outbox read and the sealing", async () => {
    const { a } = await devices.pair();
    const first = await remember(a, "Release notes live in the changelog");
    const second = await remember(a, TEXT);
    const inner = a.store.transact.bind(a.store);
    let forgot = false;
    const forgetting: Store = {
      ...a.store,
      transact: async (fn) => {
        const result = await inner(fn);
        // The first envelope is saved: the second op is still unsealed in the outbox just read.
        if (!forgot && (await a.store.sync.envelope(first)) !== undefined) {
          forgot = true;
          await a.memory.forget(CTX, { id: second });
        }
        return result;
      },
    };
    const sealedOnly: Transport = { ...a.transport, pushHeaders: () => Promise.reject(offline()) };
    await expect(createSyncService({ ...a.deps(sealedOnly), store: forgetting }).push()).rejects.toThrow("made up outage");
    expect(forgot).toBe(true);
    expect((await a.store.sync.envelope(second))?.contentCiphertext).toBeNull();
  });

  it("deletes content that expired before it was ever uploaded, although the memory was revived", async () => {
    const { a, b } = await devices.pair();
    const id = await remember(a, TEXT); // and A does not push it
    passDays(181, a, b);
    await a.memory.prune(CTX);
    passDays(91, a, b);
    await retention(a).sweepExpired();
    await a.memory.pin(CTX, { id, value: true });
    await converge(a, b);
    expect(await contentOnRelay(a, id)).toBe("gone");
    expect(await a.store.sync.relayDeletesQueued()).toBe(0);
    expect((await b.store.memories.get(id))?.pinned).toBe(true);
    expect(await b.store.sync.pending()).toEqual([]);
  });
});
