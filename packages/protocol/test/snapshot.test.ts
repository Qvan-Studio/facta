import { ed25519 } from "@noble/curves/ed25519.js";
import { describe, expect, it } from "vitest";
import { b64uEncode, toHex, utf8 } from "../src/encoding.ts";
import {
  decodeSnapshot,
  decodeSnapshotHeads,
  encodeSnapshot,
  encodeSnapshotHeads,
  manifestSigningBytes,
  SnapshotBlobSchema,
  SnapshotManifestSchema,
  type SnapshotBlob,
  type SnapshotManifest,
} from "../src/snapshot.ts";
import { loadGolden } from "../src/testing/index.ts";
import { verifyEd25519 } from "../src/verify.ts";
import { goldenHeaders } from "./golden.ts";

interface Golden {
  readonly publicKey: string;
  readonly manifest: SnapshotManifest;
  readonly signingBytesHex: string;
  readonly signature: string;
}

const golden = (): Golden => loadGolden("snapshot-manifest") as Golden;
/** The fake seed 1, 2, ... 32, built here: no key is stored anywhere. */
const SEED = Uint8Array.from({ length: 32 }, (_, i) => i + 1);

const blob = (): SnapshotBlob => ({
  manifest: golden().manifest,
  signature: golden().signature,
  headers: [goldenHeaders()[0]!.header as never],
  structures: [b64uEncode(utf8("structure"))],
  heads: b64uEncode(utf8("heads")),
});

describe("snapshot manifest", () => {
  it("signs the tag, a zero byte and the canonical manifest", () => {
    const bytes = manifestSigningBytes(golden().manifest);
    expect(toHex(bytes)).toBe(golden().signingBytesHex);
    expect(new TextDecoder().decode(bytes).startsWith("facta/snapshot/v1\u0000{")).toBe(true);
  });

  it("has a signature from the fixed seed that verifies", () => {
    const { manifest, signature, publicKey } = golden();
    expect(b64uEncode(ed25519.getPublicKey(SEED))).toBe(publicKey);
    expect(b64uEncode(ed25519.sign(manifestSigningBytes(manifest), SEED))).toBe(signature);
    expect(verifyEd25519(signature, manifestSigningBytes(manifest), publicKey)).toBe(true);
    const other = { ...manifest, headerCount: manifest.headerCount + 1 };
    expect(verifyEd25519(signature, manifestSigningBytes(other), publicKey)).toBe(false);
  });
});

describe("snapshot schema", () => {
  it("round-trips a blob", () => {
    expect(decodeSnapshot(encodeSnapshot(blob()), 1_000_000)).toEqual(blob());
  });

  it("refuses extra fields, a wrong version and missing parts", () => {
    expect(SnapshotManifestSchema.safeParse({ ...golden().manifest, extra: 1 }).success).toBe(false);
    expect(SnapshotManifestSchema.safeParse({ ...golden().manifest, v: 2 }).success).toBe(false);
    expect(SnapshotBlobSchema.safeParse({ ...blob(), extra: 1 }).success).toBe(false);
    expect(SnapshotBlobSchema.safeParse({ ...blob(), headers: [] }).success).toBe(false);
  });

  it("refuses input over the size cap before parsing it", () => {
    const bytes = encodeSnapshot(blob());
    expect(() => decodeSnapshot(bytes, bytes.length - 1)).toThrow(/too large/);
  });

  it("refuses bytes that are not JSON or not UTF-8", () => {
    expect(() => decodeSnapshot(utf8("{"), 100)).toThrow();
    expect(() => decodeSnapshot(Uint8Array.from([0xff, 0xfe]), 100)).toThrow();
  });

  it("round-trips the heads section, sorted by opId", () => {
    const [a, b] = ["0194f7c2-0000-7000-8000-00000000000a", "0194f7c2-0000-7000-8000-00000000000b"];
    const contentHash = "A".repeat(43);
    const bytes = encodeSnapshotHeads([{ opId: b!, contentHash }, { opId: a!, contentHash }]);
    expect(decodeSnapshotHeads(bytes).map((h) => h.opId)).toEqual([a, b]);
    expect(() => decodeSnapshotHeads(utf8('{"v":2,"heads":[]}'))).toThrow();
  });
});
