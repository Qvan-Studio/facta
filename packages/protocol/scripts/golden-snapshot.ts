/*
 * The Merkle and snapshot-manifest vectors. Written against node:crypto and by hand, not with the
 * code under test: each tree is spelled out, and the manifest's canonical JSON is typed with its
 * keys already in order.
 */
import { createHash } from "node:crypto";
import { ed25519 } from "@noble/curves/ed25519.js";
import { b64uEncode, toHex } from "../src/encoding.ts";

const sha = (...parts: Uint8Array[]): Buffer => createHash("sha256").update(Buffer.concat(parts)).digest();
const leaf = (text: string): Buffer => sha(Uint8Array.of(0), Buffer.from(text));
const node = (left: Buffer, right: Buffer): Buffer => sha(Uint8Array.of(1), left, right);

export function goldenMerkle(): object[] {
  const texts = Array.from({ length: 7 }, (_, i) => `{"opId":"made-up-${i}"}`);
  const [a, b, c, d, e, f, g] = texts.map(leaf) as [Buffer, Buffer, Buffer, Buffer, Buffer, Buffer, Buffer];
  const trees: [number, Buffer][] = [
    [1, a],
    [2, node(a, b)],
    [3, node(node(a, b), c)],
    [4, node(node(a, b), node(c, d))],
    [5, node(node(node(a, b), node(c, d)), e)],
    [7, node(node(node(a, b), node(c, d)), node(node(e, f), g))],
  ];
  return trees.map(([count, root]) => ({ count, leaves: texts.slice(0, count), rootHex: root.toString("hex") }));
}

export function goldenSnapshotManifest(): object {
  const seed = Uint8Array.from({ length: 32 }, (_, i) => i + 1); // fake on purpose
  const publicKey = b64uEncode(ed25519.getPublicKey(seed));
  const manifest = {
    v: 1,
    snapshotId: "0194f7c2-0000-7000-8000-0000000000aa",
    syncGroupId: "BwcHBwcHBwcHBwcHBwcHBw",
    producerDeviceId: publicKey,
    createdHlc: "00mb0lr40-0000",
    frontier: { [publicKey]: "00mb0lr40-0000" },
    headerCount: 1,
    merkleRoot: "A".repeat(43),
    heads: { sha256: "A".repeat(43), size: 5 },
  };
  const canonical =
    `{"createdHlc":"00mb0lr40-0000","frontier":{"${publicKey}":"00mb0lr40-0000"},"headerCount":1,` +
    `"heads":{"sha256":"${manifest.heads.sha256}","size":5},"merkleRoot":"${manifest.merkleRoot}",` +
    `"producerDeviceId":"${publicKey}","snapshotId":"${manifest.snapshotId}",` +
    `"syncGroupId":"${manifest.syncGroupId}","v":1}`;
  const signing = Buffer.concat([Buffer.from("facta/snapshot/v1"), Uint8Array.of(0), Buffer.from(canonical)]);
  return { publicKey, manifest, signingBytesHex: toHex(signing), signature: b64uEncode(ed25519.sign(signing, seed)) };
}
