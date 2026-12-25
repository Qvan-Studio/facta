import { describe, expect, it } from "vitest";
import { openPart, sealClearPart, sealPart } from "../../../src/adapters/crypto-noble/seal.ts";
import { codeOf, flipped } from "./support.ts";

const EPOCH = "01900000-0000-7000-8000-0000000000e1";
const KEY = new Uint8Array(32).fill(0x11);
const keyFor = (epochId: string): Uint8Array | undefined => (epochId === EPOCH ? KEY : undefined);
const AT = { opId: "01900000-0000-7000-8000-000000000001", part: "structure" } as const;
const text = Uint8Array.from({ length: 300 }, (_, i) => i % 7);
const seal = (plaintext: Uint8Array = text): Uint8Array => sealPart({ ...AT, plaintext }, EPOCH, KEY);

describe("sealed parts", () => {
  it.each([0, 1, 251, 252, 253, 1000, 262_144])("round-trips %i bytes", (n) => {
    const plaintext = Uint8Array.from({ length: n }, (_, i) => i % 250);
    const blob = seal(plaintext);
    expect((blob.length - 57) % 256).toBe(0);
    expect(openPart({ ...AT, blob }, keyFor)).toEqual(plaintext);
  });

  it("takes a snapshot's heads section far past what an op part may hold", () => {
    const at = { opId: AT.opId, part: "snapshot-heads" } as const;
    const plaintext = new Uint8Array(2_000_000).fill(7);
    const blob = sealPart({ ...at, plaintext }, EPOCH, KEY);
    expect(openPart({ ...at, blob }, keyFor).length).toBe(plaintext.length);
    expect(codeOf(() => seal(new Uint8Array(262_145)))).toBe("too-large");
  });

  it("lays out version, epoch id, nonce and box", () => {
    const blob = seal(new Uint8Array(0));
    expect(blob.length).toBe(1 + 16 + 24 + 256 + 16);
    expect(blob[0]).toBe(0x01);
    expect(Buffer.from(blob.subarray(1, 17)).toString("hex")).toBe(EPOCH.replaceAll("-", ""));
  });

  it("uses a fresh nonce every time", () => {
    expect(seal().subarray(17, 41)).not.toEqual(seal().subarray(17, 41));
  });

  it("rejects a flip of any one byte", () => {
    const blob = seal(new Uint8Array([1, 2, 3]));
    const opened: number[] = [];
    for (let i = 0; i < blob.length; i++) {
      if (codeOf(() => openPart({ ...AT, blob: flipped(blob, i) }, keyFor)) === "did not throw") opened.push(i);
    }
    expect(opened).toEqual([]);
  });

  it("binds the op id and the part name", () => {
    const blob = seal();
    const other = "01900000-0000-7000-8000-000000000002";
    expect(codeOf(() => openPart({ ...AT, opId: other, blob }, keyFor))).toBe("auth-failed");
    expect(codeOf(() => openPart({ ...AT, part: "content", blob }, keyFor))).toBe("auth-failed");
  });

  it("names an epoch this device has no key for", () => {
    expect(codeOf(() => openPart({ ...AT, blob: seal() }, () => undefined))).toBe("unknown-epoch");
  });

  it.each([[[]], [[0x02]], [[0x01, 0x00]]])("calls %j malformed", (bytes) => {
    expect(codeOf(() => openPart({ ...AT, blob: Uint8Array.from(bytes) }, keyFor))).toBe("malformed");
  });
});

describe("clear envelopes", () => {
  const blob = sealClearPart(text);

  it("is 0x00 and the padded plaintext", () => {
    expect(blob[0]).toBe(0x00);
    expect(blob.length).toBe(1 + 512);
  });

  it("opens only when the caller allows it", () => {
    expect(openPart({ ...AT, blob, allowClear: true }, keyFor)).toEqual(text);
    expect(codeOf(() => openPart({ ...AT, blob }, keyFor))).toBe("clear-not-allowed");
    expect(codeOf(() => openPart({ ...AT, blob, allowClear: false }, keyFor))).toBe("clear-not-allowed");
  });
});
