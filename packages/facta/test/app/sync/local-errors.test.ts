import { describe, expect, it } from "vitest";
import { KeyFileError } from "../../../src/adapters/crypto-noble/index.ts";
import { createSyncService } from "../../../src/app/sync/index.ts";
import type { Crypto } from "../../../src/core/ports/index.ts";
import { hlcAt } from "../../support/ops.ts";
import { heads, START, type Replica } from "./replica.ts";
import { held, OP, rejected, useWorld, write } from "./world.ts";

/* A failure of this device (key file, file system) says nothing about the op. */

const FAILURES = [
  ["a missing key file", () => new KeyFileError("missing", "made up: no key file")],
  ["a file system error", () => Object.assign(new Error("made up: EIO"), { code: "EIO" })],
] as const;

const failingSync = (on: Replica, error: () => Error) => {
  const crypto: Crypto = {
    ...on.crypto,
    open: () => {
      throw error();
    },
  };
  return createSyncService({ ...on.deps(), crypto });
};

describe("a local failure while opening a remote op", () => {
  const world = useWorld();

  it.each(FAILURES)("ends the pull at %s and keeps the page for later", async (_name, error) => {
    const { a, b } = await world.pair();
    await write(a);
    await a.sync.push();
    const frontier = await b.store.sync.pullFrontier();

    await expect(failingSync(b, error).pull()).rejects.toThrow("made up");
    expect(await rejected(b)).toEqual([]);
    expect(await held(b)).toEqual([]);
    expect(await b.store.sync.pullFrontier()).toEqual(frontier);

    expect(await b.sync.pull()).toMatchObject({ applied: 1, rejected: 0 });
    expect(await heads(b)).toEqual(await heads(a));
  });

  it.each(FAILURES)("leaves a held op as it was at %s", async (_name, error) => {
    const { a, b } = await world.pair();
    const epochId = await a.crypto.createEpoch();
    await a.crypto.setCurrentEpoch(epochId);
    const id = await write(a);
    await a.sync.push();
    await b.sync.pull();
    const before = await b.store.sync.pending();
    expect(await held(b)).toEqual([[id, "unknown-epoch"]]);

    await expect(failingSync(b, error).pull()).rejects.toThrow("made up");
    expect(await b.store.sync.pending()).toEqual(before);
    expect(await rejected(b)).toEqual([]);

    await b.crypto.unwrapKey(epochId, a.crypto.wrapKey(epochId, b.crypto.device().kemPublicKey));
    expect(await b.sync.pull()).toMatchObject({ released: 1 });
  });

  it.each([
    ["is not JSON", new TextEncoder().encode("not json"), OP],
    ["is not UTF-8", new Uint8Array([0xff, 0xfe]), OP],
    ["does not decrypt", new TextEncoder().encode("{}"), "0194f7c2-0000-7000-8000-00000000000b"],
  ])("still rejects a part that %s", async (_name, plaintext, sealedFor) => {
    const { a, b } = await world.pair();
    const structure = a.crypto.seal({ opId: sealedFor, part: "structure", plaintext });
    const content = a.crypto.seal({ opId: OP, part: "content", plaintext: new TextEncoder().encode("null") });
    const header = a.crypto.signHeader({
      v: 1,
      opId: OP,
      hlc: hlcAt(START + 60_000),
      deviceId: a.deviceId,
      syncGroupId: a.syncGroupId(),
      structureHash: a.crypto.hash(structure),
      contentHash: a.crypto.hash(content),
    });
    await a.transport.pushHeaders([header]);
    await a.transport.putBody(OP, "structure", structure);
    await a.transport.putBody(OP, "content", content);
    expect(await b.sync.pull()).toMatchObject({ rejected: 1 });
    expect(await rejected(b)).toEqual([[OP, "invalid-part"]]);
  });
});
