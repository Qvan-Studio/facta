/*
 * Loads the frozen golden vectors in test/golden/. This is the only file in the package that
 * reads the file system; the relay and client test suites import it through
 * `@qvan-studio/facta-protocol/testing`. The path is relative to this file, so it works from src/
 * and from dist/ (both sit two levels below the package root).
 */
import { readdirSync, readFileSync } from "node:fs";
import { fromHex } from "../encoding.ts";

export type GoldenName = "keys" | "canonical" | "headers" | "invalid-headers" | "requests" | "trust" | "merkle" | "snapshot-manifest";
export type GoldenKeyName = "deviceA" | "deviceB" | "deviceC" | "recovery" | "recovery2";

const GOLDEN_DIR = new URL("../../test/golden/", import.meta.url);

/** Raw bytes of one file in the golden directory (a `.json` file or MANIFEST.sha256). */
export function readGoldenFile(fileName: string): Uint8Array {
  if (!/^[A-Za-z0-9._-]+$/.test(fileName)) throw new Error(`readGoldenFile: bad file name: ${fileName}`);
  return new Uint8Array(readFileSync(new URL(fileName, GOLDEN_DIR)));
}

/** Names of every file in the golden directory, sorted. */
export function listGoldenFiles(): string[] {
  return readdirSync(GOLDEN_DIR).sort();
}

/** The parsed JSON of `test/golden/<name>.json`. */
export function loadGolden(name: GoldenName): unknown {
  return JSON.parse(new TextDecoder().decode(readGoldenFile(`${name}.json`)));
}

/** The fixed 32-byte test seed behind a named golden key. Fake on purpose: never a real key. */
export function goldenSeed(name: GoldenKeyName): Uint8Array {
  const keys = loadGolden("keys") as Record<GoldenKeyName, { seedHex: string }>;
  return fromHex(keys[name].seedHex);
}
