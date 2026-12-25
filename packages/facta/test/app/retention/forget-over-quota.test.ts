import { describe, expect, it } from "vitest";
import { TransportError, type Transport } from "../../../src/core/ports/index.ts";
import { CTX } from "../sync/replica.ts";
import { contentOnRelay, deleted, passDays, remember, retention, useDevices, type Device } from "./support.ts";

const TEXT = "Use pnpm in this repo";
const full = () => new TransportError("over-quota", "made up: the group is full");

/** A relay that has no room for this op's header, or for its content. */
const refusing = (on: Device, opId: string, what: "header" | "content"): Transport => ({
  ...on.transport,
  pushHeaders: (headers) =>
    what === "header" && headers.some((h) => h.opId === opId) ? Promise.reject(full()) : on.transport.pushHeaders(headers),
  putBody: (id, part, bytes) =>
    what === "content" && id === opId && part === "content"
      ? Promise.reject(full())
      : on.transport.putBody(id, part, bytes),
});

const pushedHeaders = (on: Device) => on.calls.log.filter((c) => c.startsWith("push:")).map((c) => c.slice(5));
const forgetOpOf = async (on: Device, id: string) =>
  (await on.store.ops.forComponent(id)).find((op) => op.structure.type === "forget/v1")!.opId;

describe("forgetting while the group is over its quota", () => {
  const devices = useDevices();

  it("sends the Forget behind a refused upload, so its delete goes out", async () => {
    const { a } = await devices.pair();
    const old = await remember(a, TEXT);
    await a.sync.push();
    const tooBig = await remember(a, "Release notes live in the changelog");
    const sync = a.restart(refusing(a, tooBig, "content"));
    await expect(sync.syncOnce()).rejects.toThrow("the group is full");
    const later = await remember(a, "Deploy from the main branch");
    await a.memory.forget(CTX, { id: old });

    await expect(sync.syncOnce()).rejects.toThrow("the group is full");
    expect(deleted(a)).toEqual([old]);
    expect(await contentOnRelay(a, old)).toBe("gone");
    expect(await a.store.sync.outboxCount(a.deviceId)).toBe(2); // the refused memory and the one behind it
    expect(a.calls.log).not.toContain(`put:${later}:content`);
  });

  it("still deletes expired content, after the pull, while the group is full", async () => {
    const { a } = await devices.pair();
    const old = await remember(a, TEXT);
    await a.sync.syncOnce();
    passDays(181, a);
    await a.memory.prune(CTX);
    await a.sync.syncOnce();
    passDays(91, a);
    await retention(a).sweepExpired();
    const tooBig = await remember(a, "Release notes live in the changelog");

    await expect(a.restart(refusing(a, tooBig, "content")).syncOnce()).rejects.toThrow("the group is full");
    expect(deleted(a)).toEqual([old]);
  });

  it("never pushes a header past a refused one, which would block it for good", async () => {
    const { a } = await devices.pair();
    const old = await remember(a, TEXT);
    await a.sync.push();
    const tooBig = await remember(a, "Release notes live in the changelog");
    await a.memory.forget(CTX, { id: old });
    a.calls.log.length = 0;

    await expect(a.restart(refusing(a, tooBig, "header")).syncOnce()).rejects.toThrow("the group is full");
    expect(pushedHeaders(a)).not.toContain(await forgetOpOf(a, old));
    expect(deleted(a)).toEqual([]);
    await a.sync.syncOnce(); // room again: everything goes, in order
    expect(await a.store.sync.outboxCount(a.deviceId)).toBe(0);
    expect(deleted(a)).toEqual([old]);
  });

  it("sends the headers ahead of a refused one, a Forget among them", async () => {
    const { a } = await devices.pair();
    const old = await remember(a, TEXT);
    await a.sync.push();
    await a.memory.forget(CTX, { id: old });
    const tooBig = await remember(a, "Release notes live in the changelog");

    await expect(a.restart(refusing(a, tooBig, "header")).syncOnce()).rejects.toThrow("the group is full");
    expect(deleted(a)).toEqual([old]);
  });

  it("still pulls, and reports the quota, when the relay rate limits the headers behind it", async () => {
    const { a, b } = await devices.pair();
    const old = await remember(a, TEXT);
    await a.sync.push();
    const tooBig = await remember(a, "Release notes live in the changelog");
    // More than one request's headers, so some of them wait for the removals pass.
    for (let i = 0; i < 120; i++) await remember(a, `Made up filler ${i} about topic ${i * 7919}`);
    await a.memory.forget(CTX, { id: old });
    const theirs = await remember(b, "Deploy with docker");
    await b.sync.push();
    const inner = refusing(a, tooBig, "content");
    let requests = 0;
    const limited: Transport = {
      ...inner,
      pushHeaders: (headers) =>
        (requests += 1) > 1
          ? Promise.reject(new TransportError("rate-limited", "made up: slow down"))
          : inner.pushHeaders(headers),
    };
    await expect(a.restart(limited).syncOnce()).rejects.toThrow("the group is full");
    expect(await a.store.memories.get(theirs)).not.toBeNull();
  });

  it("sends the headers behind a refused upload in batches", async () => {
    const { a } = await devices.pair();
    const old = await remember(a, TEXT);
    await a.sync.push();
    const tooBig = await remember(a, "Release notes live in the changelog");
    for (let i = 0; i < 120; i++) await remember(a, `Made up filler ${i} about topic ${i * 7919}`);
    await a.memory.forget(CTX, { id: old });
    const inner = refusing(a, tooBig, "content");
    const sizes: number[] = [];
    const counting: Transport = {
      ...inner,
      pushHeaders: (headers) => (sizes.push(headers.length), inner.pushHeaders(headers)),
    };
    await expect(a.restart(counting).syncOnce()).rejects.toThrow("the group is full");
    expect(deleted(a)).toEqual([old]);
    expect(sizes.length).toBeLessThanOrEqual(3);
  });
});
