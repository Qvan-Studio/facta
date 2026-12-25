import { sha256 } from "@noble/hashes/sha2.js";
import { describe, expect, it } from "vitest";
import { fromHex, toHex, utf8 } from "../src/encoding.ts";
import { merkleLeaf, merkleNode, merkleRoot, merkleRootOfLeaves } from "../src/merkle.ts";
import { loadGolden } from "../src/testing/index.ts";

interface GoldenMerkle {
  readonly count: number;
  readonly leaves: readonly string[]; // the canonical header bytes, as UTF-8 text
  readonly rootHex: string;
}

const golden = (): GoldenMerkle[] => loadGolden("merkle") as GoldenMerkle[];
const leaves = (n: number): Uint8Array[] => Array.from({ length: n }, (_, i) => utf8(`leaf-${i}`));
const hex = (bytes: Uint8Array): string => toHex(bytes);

describe("merkle", () => {
  it("has vectors for 1, 2, 3, 4, 5 and 7 leaves", () => {
    expect(golden().map((v) => v.count)).toEqual([1, 2, 3, 4, 5, 7]);
  });

  it.each(golden())("root of $count leaves matches the golden vector", ({ count, leaves: texts, rootHex }) => {
    expect(texts).toHaveLength(count);
    expect(hex(merkleRoot(texts.map(utf8)))).toBe(rootHex);
  });

  it("prefixes leaves with 0x00 and nodes with 0x01", () => {
    const [a, b] = leaves(2) as [Uint8Array, Uint8Array];
    expect(merkleLeaf(a)).toEqual(sha256(Uint8Array.from([0, ...a])));
    expect(merkleNode(merkleLeaf(a), merkleLeaf(b))).toEqual(
      sha256(Uint8Array.from([1, ...merkleLeaf(a), ...merkleLeaf(b)])),
    );
  });

  it("promotes an odd last node unchanged instead of duplicating it", () => {
    const [a, b, c] = leaves(3).map(merkleLeaf) as [Uint8Array, Uint8Array, Uint8Array];
    expect(merkleRoot(leaves(3))).toEqual(merkleNode(merkleNode(a, b), c));
    expect(merkleRoot(leaves(3))).not.toEqual(merkleRoot([...leaves(3), leaves(3)[2]!]));
    expect(merkleRootOfLeaves([a, b, c])).toEqual(merkleRoot(leaves(3)));
  });

  it("changes when two leaves swap", () => {
    const [a, b, c] = leaves(3) as [Uint8Array, Uint8Array, Uint8Array];
    expect(merkleRoot([b, a, c])).not.toEqual(merkleRoot([a, b, c]));
  });

  it("does not let a leaf that is a node's preimage collide with that node", () => {
    const [a, b] = leaves(2) as [Uint8Array, Uint8Array];
    const preimage = Uint8Array.from([...merkleLeaf(a), ...merkleLeaf(b)]);
    expect(merkleRoot([preimage])).not.toEqual(merkleRoot([a, b]));
  });

  it("throws on an empty list", () => {
    expect(() => merkleRoot([])).toThrow();
    expect(() => merkleRootOfLeaves([])).toThrow();
  });

  it("returns a copy for a single leaf", () => {
    const leaf = merkleLeaf(utf8("x"));
    const root = merkleRootOfLeaves([leaf]);
    root.fill(0);
    expect(hex(leaf)).not.toBe(hex(new Uint8Array(32)));
    expect(fromHex(hex(leaf))).toEqual(merkleLeaf(utf8("x")));
  });
});
