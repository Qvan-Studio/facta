import { headerSigningInput } from "@qvan-studio/facta-protocol";
import { beforeEach, describe, expect, it } from "vitest";
import { TransportError, type Transport } from "../../src/core/ports/index.ts";
import { newUuidV7 } from "../../src/core/op/ids.ts";
import { hlcAt } from "../support/ops.ts";
import { makeKey, makeWorld, type Sealed, type World } from "./transport-world.ts";

/** A transport for `world.device` on a relay that has no group yet. */
export type MakeTransport = (world: World) => Promise<Transport>;

export async function kindOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof TransportError) return error.kind;
    throw error;
  }
  return "did not throw";
}

const ids = (sealed: readonly Sealed[]): string[] => sealed.map((s) => s.header.opId);
const headers = (sealed: readonly Sealed[]) => sealed.map((s) => s.header);
const bytesOf = (value: unknown): Uint8Array => new TextEncoder().encode(JSON.stringify(value));

export function runTransportContract(make: MakeTransport): void {
  let world: World;
  let transport: Transport;
  const registered = async (): Promise<void> => {
    await transport.createGroup(world.request);
  };
  const pushed = async (...at: number[]): Promise<Sealed[]> => {
    const ops = at.map((t) => world.sealed(t));
    await transport.pushHeaders(headers(ops));
    return ops;
  };

  beforeEach(async () => {
    world = makeWorld();
    transport = await make(world);
  });

  describe("Transport contract: groups and headers", () => {
    it("creates a group once; the same request again is `exists`", async () => {
      expect(await transport.createGroup(world.request)).toBe("created");
      expect(await transport.createGroup(world.request)).toBe("exists");
    });

    it("refuses requests for a group that does not exist", async () => {
      expect(await kindOf(transport.pushHeaders(headers([world.sealed(10)])))).toBe("unauthorized");
    });

    it("accepts new headers and reports identical ones as duplicates", async () => {
      await registered();
      const op = world.sealed(10);
      expect(await transport.pushHeaders([op.header])).toEqual({ accepted: ids([op]), duplicate: [] });
      expect(await transport.pushHeaders([op.header])).toEqual({ accepted: [], duplicate: ids([op]) });
    });

    it("refuses another header under a stored opId, naming it", async () => {
      await registered();
      const [op] = await pushed(10);
      const { header } = world.sealed(20);
      const forged = { ...header, opId: op!.header.opId };
      const resigned = { ...forged, signature: world.device.sign(headerSigningInput(forged)) };
      const error = await transport.pushHeaders([resigned]).catch((e: unknown) => e);
      expect(error).toMatchObject({ kind: "conflict", opId: op!.header.opId });
    });

    it("requires a rising hlc per device and stores nothing of a refused batch", async () => {
      await registered();
      await pushed(10);
      const batch = [world.sealed(20), world.sealed(5)];
      expect(await kindOf(transport.pushHeaders(headers(batch)))).toBe("out-of-order");
      const page = await transport.pullHeaders({}, 100);
      expect(page.headers.map((h) => h.opId)).not.toContain(batch[0]!.header.opId);
    });

    it("returns headers in order-key order, after the frontier, in pages", async () => {
      await registered();
      const other = makeKey();
      const add = world.sealed(3, { trustType: "device-add", subject: other.publicKey });
      await transport.pushHeaders([add.header]);
      const mine = await pushed(30, 40);
      const wanted = [...world.request.headers, add.header, ...headers(mine)].map((h) => h.opId);

      const all = await transport.pullHeaders({}, 100);
      expect([all.headers.map((h) => h.opId), all.more]).toEqual([wanted, false]);

      const first = await transport.pullHeaders({}, 2);
      expect([first.headers.map((h) => h.opId), first.more]).toEqual([wanted.slice(0, 2), true]);
      const rest = await transport.pullHeaders({ [world.device.publicKey]: first.headers[1]!.hlc }, 100);
      expect([rest.headers.map((h) => h.opId), rest.more]).toEqual([wanted.slice(2), false]);
    });
  });

  describe("Transport contract: bodies", () => {
    let op: Sealed;
    beforeEach(async () => {
      await registered();
      [op] = (await pushed(10)) as [Sealed];
    });

    it("says `missing` until a body is uploaded, then returns its bytes", async () => {
      const { opId } = op.header;
      expect(await transport.getBody(opId, "content")).toEqual({ kind: "missing" });
      await transport.putBody(opId, "content", op.content);
      await transport.putBody(opId, "content", op.content); // idempotent
      const result = await transport.getBody(opId, "content");
      expect(result.kind === "ok" && Buffer.from(result.bytes).equals(Buffer.from(op.content))).toBe(true);
    });

    it("says `missing` for an op it never heard of", async () => {
      expect(await transport.getBody(newUuidV7(1, new Uint8Array(10)), "structure")).toEqual({ kind: "missing" });
    });

    it("checks a body against the hash in its header", async () => {
      expect(await kindOf(transport.putBody(op.header.opId, "structure", op.content))).toBe("hash-mismatch");
      expect(await kindOf(transport.putBody(newUuidV7(1, new Uint8Array(10)), "structure", op.structure))).toBe("not-found");
    });

    it("says `gone` after deleteBodies and refuses the upload; the structure stays", async () => {
      const { opId } = op.header;
      await transport.putBody(opId, "structure", op.structure);
      await transport.putBody(opId, "content", op.content);
      await transport.deleteBodies([opId]);
      expect(await transport.getBody(opId, "content")).toEqual({ kind: "gone" });
      expect(await kindOf(transport.putBody(opId, "content", op.content))).toBe("gone");
      expect((await transport.getBody(opId, "structure")).kind).toBe("ok");
    });
  });

  describe("Transport contract: deleting bodies", () => {
    let op: Sealed;
    beforeEach(async () => {
      await registered();
      [op] = (await pushed(10)) as [Sealed];
    });

    it("takes the same delete twice", async () => {
      const { opId } = op.header;
      await transport.putBody(opId, "content", op.content);
      await transport.deleteBodies([opId]);
      await transport.deleteBodies([opId]);
      expect(await transport.getBody(opId, "content")).toEqual({ kind: "gone" });
    });

    it("leaves a tombstone for a body never uploaded: GET and PUT both answer gone", async () => {
      const { opId } = op.header;
      await transport.deleteBodies([opId]);
      expect(await transport.getBody(opId, "content")).toEqual({ kind: "gone" });
      expect(await kindOf(transport.putBody(opId, "content", op.content))).toBe("gone");
    });
  });

  describe("Transport contract: snapshots", () => {
    const snapshot = (n: number) => {
      const id = newUuidV7(world.baseMs + n, new Uint8Array(10).fill(n));
      // A whole manifest, made up: a transport checks its shape and nothing else.
      const manifest = {
        v: 1,
        snapshotId: id,
        syncGroupId: world.syncGroupId,
        producerDeviceId: world.device.publicKey,
        createdHlc: hlcAt(world.baseMs + n),
        frontier: { [world.device.publicKey]: hlcAt(world.baseMs + n) },
        headerCount: n,
        merkleRoot: "A".repeat(43),
        heads: { sha256: "A".repeat(43), size: n },
      };
      return { id, bytes: bytesOf({ manifest, signature: "A".repeat(86) }), manifest };
    };

    it("keeps the two newest and returns their bytes", async () => {
      await registered();
      const all = [snapshot(1), snapshot(2), snapshot(3)];
      for (const each of all) await transport.putSnapshot(each.id, each.bytes);
      const listed = await transport.latestSnapshots();
      expect(listed.map((s) => [s.id, s.manifest, s.size])).toEqual(
        [all[2]!, all[1]!].map((s) => [s.id, s.manifest, s.bytes.length]),
      );
      expect(Buffer.from(await transport.getSnapshot(all[2]!.id)).equals(Buffer.from(all[2]!.bytes))).toBe(true);
      expect(await kindOf(transport.getSnapshot(all[0]!.id))).toBe("not-found");
    });

    it("lists nothing before an upload and refuses a second one under the same id", async () => {
      await registered();
      expect(await transport.latestSnapshots()).toEqual([]);
      const one = snapshot(1);
      await transport.putSnapshot(one.id, one.bytes);
      expect(await kindOf(transport.putSnapshot(one.id, one.bytes))).toBe("conflict");
    });
  });

  describe("Transport contract: recovery", () => {
    beforeEach(registered);

    it("finds the group of a recovery key, and nothing for another key", async () => {
      expect(await transport.lookupGroups(world.recovery)).toEqual([world.syncGroupId]);
      expect(await transport.lookupGroups(makeKey())).toEqual([]);
    });

    it("finds nothing for a rotated-out key and the group for the new one", async () => {
      const next = makeKey();
      const rotate = world.sealed(10, { trustType: "recovery-rotate", subject: next.publicKey });
      await transport.pushHeaders([rotate.header]);
      expect(await transport.lookupGroups(world.recovery)).toEqual([]);
      expect(await transport.lookupGroups(next)).toEqual([world.syncGroupId]);
    });

    it("pushes a recovery-signed device-add with requests signed by the recovery key", async () => {
      const added = makeKey();
      const options = { author: added, signer: world.recovery, trustType: "device-add", subject: added.publicKey } as const;
      const add = world.sealed(10, options);
      expect(await transport.as(world.recovery).pushHeaders([add.header])).toEqual({ accepted: ids([add]), duplicate: [] });
    });
  });
}
