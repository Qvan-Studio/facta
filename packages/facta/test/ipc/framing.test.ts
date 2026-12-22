import { describe, expect, it } from "vitest";
import { createFrameDecoder, encodeFrame, FrameTooLargeError } from "../../src/ipc/framing.ts";

const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);

describe("encodeFrame", () => {
  it("emits one JSON line ending in a newline", () => {
    const frame = encodeFrame({ a: "x\ny" });
    expect(frame).toBe('{"a":"x\\ny"}\n');
    expect(frame.indexOf("\n")).toBe(frame.length - 1);
  });
});

describe("createFrameDecoder", () => {
  it("returns nothing until a newline arrives", () => {
    const decoder = createFrameDecoder(1024);
    expect(decoder.push(bytes('{"a":'))).toEqual([]);
    expect(decoder.push(bytes("1}\n"))).toEqual(['{"a":1}']);
  });

  it("splits several lines joined in one chunk and skips empty lines", () => {
    const decoder = createFrameDecoder(1024);
    expect(decoder.push(bytes("one\n\ntwo\r\nthree"))).toEqual(["one", "two"]);
    expect(decoder.push(bytes("\n"))).toEqual(["three"]);
  });

  it("decodes a multi-byte character split across chunks", () => {
    const decoder = createFrameDecoder(1024);
    const whole = bytes("caf\u00e9 \u{1f600}\n");
    const out: string[] = [];
    for (const byte of whole) out.push(...decoder.push(Uint8Array.of(byte)));
    expect(out).toEqual(["caf\u00e9 \u{1f600}"]);
  });

  it("accepts a line of exactly the cap and rejects one byte more", () => {
    const ok = createFrameDecoder(16);
    expect(ok.push(bytes(`${"a".repeat(16)}\n`))).toEqual(["a".repeat(16)]);
    const tooBig = createFrameDecoder(16);
    expect(() => tooBig.push(bytes(`${"a".repeat(17)}\n`))).toThrow(FrameTooLargeError);
  });

  it("rejects an unterminated line over the cap without waiting for a newline", () => {
    const decoder = createFrameDecoder(16);
    expect(decoder.push(bytes("a".repeat(10)))).toEqual([]);
    expect(() => decoder.push(bytes("a".repeat(10)))).toThrow(FrameTooLargeError);
  });

  it("counts bytes, not characters", () => {
    const decoder = createFrameDecoder(8);
    expect(() => decoder.push(bytes(`${"\u00e9".repeat(5)}\n`))).toThrow(FrameTooLargeError);
  });

  it("defaults to a 1 MiB cap", () => {
    const decoder = createFrameDecoder();
    const line = "a".repeat(1_048_576);
    expect(decoder.push(bytes(`${line}\n`))).toHaveLength(1);
    expect(() => createFrameDecoder().push(bytes("a".repeat(1_048_577)))).toThrow(FrameTooLargeError);
  });
});
