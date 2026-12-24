/*
 * The Merkle tree over a snapshot's headers (README, "Snapshots"). Leaves are SHA-256(0x00 ||
 * canonical header bytes), nodes SHA-256(0x01 || left || right), and a level's odd last node moves
 * up unchanged: duplicating it would let two leaf lists share a root. The caller orders the leaves
 * by order key and refuses duplicate opIds.
 */
import { sha256 } from "@noble/hashes/sha2.js";

const LEAF = 0x00;
const NODE = 0x01;

export function merkleLeaf(canonicalHeaderBytes: Uint8Array): Uint8Array {
  const input = new Uint8Array(1 + canonicalHeaderBytes.length);
  input[0] = LEAF;
  input.set(canonicalHeaderBytes, 1);
  return sha256(input);
}

export function merkleNode(left: Uint8Array, right: Uint8Array): Uint8Array {
  const input = new Uint8Array(1 + left.length + right.length);
  input[0] = NODE;
  input.set(left, 1);
  input.set(right, 1 + left.length);
  return sha256(input);
}

/** For a caller that hashes its leaves itself, to yield between them. Throws on an empty list. */
export function merkleRootOfLeaves(leaves: readonly Uint8Array[]): Uint8Array {
  if (leaves.length === 0) throw new Error("merkle: no leaves");
  let level: readonly Uint8Array[] = leaves;
  while (level.length > 1) {
    const next: Uint8Array[] = [];
    for (let i = 0; i < level.length; i += 2) {
      const [left, right] = [level[i] as Uint8Array, level[i + 1]];
      next.push(right === undefined ? left : merkleNode(left, right));
    }
    level = next;
  }
  return Uint8Array.from(level[0] as Uint8Array);
}

export function merkleRoot(canonicalHeaders: readonly Uint8Array[]): Uint8Array {
  return merkleRootOfLeaves(canonicalHeaders.map(merkleLeaf));
}
