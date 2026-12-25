import { sha256 } from "@noble/hashes/sha2.js";
import { goldenSeed, loadGolden as loadViaPackage } from "@qvan-studio/facta-protocol/testing";
import { describe, expect, it } from "vitest";
import { toHex } from "../src/encoding.ts";
import { listGoldenFiles, loadGolden, readGoldenFile } from "../src/testing/index.ts";

const MANIFEST = "MANIFEST.sha256";
const GOLDEN_JSON = ["canonical", "headers", "invalid-headers", "keys", "merkle", "requests", "snapshot-manifest", "trust"] as const;

function manifestEntries(): Map<string, string> {
  const text = new TextDecoder().decode(readGoldenFile(MANIFEST));
  const entries = text
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => {
      const match = /^([0-9a-f]{64}) {2}(\S+)$/.exec(line);
      if (match?.[1] === undefined || match[2] === undefined) throw new Error(`bad manifest line: ${line}`);
      return [match[2], match[1]] as const;
    });
  return new Map(entries);
}

describe("golden manifest", () => {
  it("lists exactly the golden JSON files", () => {
    expect([...manifestEntries().keys()].sort()).toEqual(GOLDEN_JSON.map((name) => `${name}.json`));
  });

  it("has no golden file that the manifest does not cover", () => {
    expect(listGoldenFiles()).toEqual([MANIFEST, ...GOLDEN_JSON.map((name) => `${name}.json`)].sort());
  });

  it.each(GOLDEN_JSON)("%s.json matches its recorded SHA-256 (frozen: see README)", (name) => {
    const expected = manifestEntries().get(`${name}.json`);
    expect(toHex(sha256(readGoldenFile(`${name}.json`)))).toBe(expected);
  });

  it("exposes every golden file through loadGolden", () => {
    for (const name of GOLDEN_JSON) expect(loadGolden(name)).toBeTypeOf("object");
  });

  it("resolves through the package's ./testing export", () => {
    expect(loadViaPackage("keys")).toEqual(loadGolden("keys"));
    expect(goldenSeed("deviceA")).toEqual(new Uint8Array(32).fill(1));
    expect(goldenSeed("recovery2")).toEqual(new Uint8Array(32).fill(0x10));
  });
});
