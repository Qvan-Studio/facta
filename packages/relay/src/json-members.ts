/*
 * Finds named members of a JSON object's top level without building any of it: a few bytes of JSON
 * can expand to hundreds of bytes of heap. One pass, strings and nesting tracked by a counter, so
 * the memory used does not grow with the input.
 *
 * It checks the object's own punctuation, that brackets and strings close and that the text is
 * UTF-8. It does not check the inside of a value (whether `[` is closed by `]` or `}`, whether a
 * word is a JSON one), nor the escapes of a name too short or too long to be a wanted one. A caller
 * that parses a value finds that out for that value. For
 * any input JSON.parse accepts, the members found here are the ones it would read, or the input is
 * refused for naming one twice.
 */
import { isUtf8 } from "node:buffer";
import { setImmediate as nextTurn } from "node:timers/promises";
import { RelayError } from "./errors.ts";

/** How much is read between two turns of the event loop. */
const SLICE_BYTES = 4 * 1024 * 1024;

export interface Member {
  readonly start: number; // the value's first byte
  readonly end: number; // past its last
  /** Objects and arrays inside one another, the value itself being the first; 0 for any other. */
  readonly depth: number;
}

const QUOTE = 0x22;
const BACKSLASH = 0x5c;
const COMMA = 0x2c;
const COLON = 0x3a;
const OPEN_ARRAY = 0x5b;
const OPEN_OBJECT = 0x7b;
const CLOSE_ARRAY = 0x5d;
const CLOSE_OBJECT = 0x7d;

const isSpace = (byte: number): boolean => byte === 0x20 || byte === 0x0a || byte === 0x0d || byte === 0x09;
const isOpen = (byte: number): boolean => byte === OPEN_OBJECT || byte === OPEN_ARRAY;
const isClose = (byte: number): boolean => byte === CLOSE_OBJECT || byte === CLOSE_ARRAY;
/** A byte of a number, `true`, `false` or `null`. */
const isScalar = (byte: number): boolean =>
  (byte >= 0x30 && byte <= 0x39) || (byte >= 0x61 && byte <= 0x7a) || byte === 0x45 || byte === 0x2b || byte === 0x2d || byte === 0x2e;

const notAnObject = (): RelayError => new RelayError("invalid-request", "The body is not a JSON object");

/** What may come next in the top-level object. */
type Expect = "object" | "first-name" | "name" | "colon" | "value" | "comma-or-end" | "nothing";

class Scanner {
  readonly members = new Map<string, Member>();
  private readonly bytes: Buffer;
  private readonly wanted: readonly string[];
  private expect: Expect = "object";
  private at = 0;
  private depth = 0; // open brackets
  private deepest = 0; // within the value being read, the top-level object included
  private inString = false;
  private escaped = false;
  private inScalar = false;
  private tokenStart = 0; // of the name or value being read
  private name: string | undefined; // set while a wanted value is read

  constructor(bytes: Buffer, wanted: readonly string[]) {
    this.bytes = bytes;
    this.wanted = wanted;
  }

  read(end: number): void {
    while (this.at < end) {
      if (this.inString) this.readString(end);
      else this.readByte(this.bytes[this.at] ?? 0, this.at++);
    }
  }

  finish(): void {
    if (this.expect !== "nothing") throw notAnObject();
  }

  /** The loop most of a large body goes through. */
  private readString(end: number): void {
    const bytes = this.bytes;
    let at = this.at;
    let escaped = this.escaped;
    for (; at < end; at++) {
      if (escaped) escaped = false;
      else if (bytes[at] === BACKSLASH) escaped = true;
      else if (bytes[at] === QUOTE) break;
    }
    this.escaped = escaped;
    this.at = at;
    if (at === end) return;
    this.at = at + 1;
    this.inString = false;
    if (this.depth === 1) this.closeString(this.at);
  }

  /** A string of the top-level object has ended: a name, or a whole value. */
  private closeString(end: number): void {
    if (this.expect === "colon") this.readName(end);
    else this.closeValue(end);
  }

  private readByte(byte: number, at: number): void {
    if (this.depth > 1) return this.readNested(byte, at);
    if (this.inScalar) {
      if (isScalar(byte)) return;
      this.inScalar = false;
      this.closeValue(at);
    }
    if (!isSpace(byte)) this.readTopLevel(byte, at);
  }

  private readTopLevel(byte: number, at: number): void {
    const expect = this.expect;
    if (expect === "object" && byte === OPEN_OBJECT) {
      this.depth = 1;
      this.expect = "first-name";
    } else if ((expect === "first-name" || expect === "name") && byte === QUOTE) {
      this.openString(at);
      this.expect = "colon";
    } else if (expect === "colon" && byte === COLON) this.expect = "value";
    else if (expect === "value") this.openValue(byte, at);
    else if (expect === "comma-or-end" && byte === COMMA) this.expect = "name";
    else if ((expect === "comma-or-end" || expect === "first-name") && byte === CLOSE_OBJECT) {
      this.depth = 0;
      this.expect = "nothing";
    } else throw notAnObject();
  }

  private openString(at: number): void {
    this.inString = true;
    this.tokenStart = at;
  }

  private openValue(byte: number, at: number): void {
    this.expect = "comma-or-end";
    this.tokenStart = at;
    this.deepest = 1;
    if (byte === QUOTE) this.openString(at);
    else if (isOpen(byte)) this.depth = this.deepest = 2;
    else if (isScalar(byte)) this.inScalar = true;
    else throw notAnObject();
  }

  private readNested(byte: number, at: number): void {
    if (byte === QUOTE) this.inString = true;
    else if (isOpen(byte)) this.deepest = Math.max(this.deepest, ++this.depth);
    else if (isClose(byte) && --this.depth === 1) this.closeValue(at + 1);
  }

  private readName(end: number): void {
    const start = this.tokenStart;
    this.name = this.wanted.find((wanted) => {
      // Quoted, a character takes one byte, or six as an escape: outside that it is another name.
      if (end - start < wanted.length + 2 || end - start > 6 * wanted.length + 2) return false;
      return decodeName(this.bytes.toString("utf8", start, end)) === wanted;
    });
    if (this.name !== undefined && this.members.has(this.name)) {
      throw new RelayError("invalid-request", `The body names "${this.name}" twice`);
    }
  }

  private closeValue(end: number): void {
    if (this.name === undefined) return;
    this.members.set(this.name, { start: this.tokenStart, end, depth: this.deepest - 1 });
    this.name = undefined;
  }
}

/** A name with its escapes undone, so `"\u006danifest"` is "manifest" here as for JSON.parse. */
function decodeName(quoted: string): string {
  if (!quoted.includes("\\")) return quoted.slice(1, -1);
  try {
    return JSON.parse(quoted) as string;
  } catch {
    throw notAnObject();
  }
}

/** The end of the slice that starts at `from`, moved so that it cuts no UTF-8 character in two. */
function sliceEnd(bytes: Buffer, from: number, sliceBytes: number): number {
  let end = Math.min(bytes.length, from + sliceBytes);
  // A character has at most three continuation bytes; more than that is not UTF-8 anyway.
  for (let i = 0; i < 3 && end < bytes.length && ((bytes[end] ?? 0) & 0xc0) === 0x80; i++) end++;
  return end;
}

/**
 * The `wanted` members the object in `bytes` has, by name. Rejects with `invalid-request` unless
 * `bytes` is one object, with nothing but whitespace around it, that names none of them twice.
 */
export async function findMembers(
  bytes: Uint8Array,
  wanted: readonly string[],
  sliceBytes = SLICE_BYTES,
): Promise<ReadonlyMap<string, Member>> {
  const view = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const scanner = new Scanner(view, wanted);
  for (let from = 0; from < view.length; ) {
    const end = sliceEnd(view, from, sliceBytes);
    if (!isUtf8(view.subarray(from, end))) throw new RelayError("invalid-request", "The body is not UTF-8");
    scanner.read(end);
    from = end;
    if (from < view.length) await nextTurn();
  }
  scanner.finish();
  return scanner.members;
}
