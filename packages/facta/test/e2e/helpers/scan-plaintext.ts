import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

/* Looking for text or key bytes in what the relay stored, in every form they could have been written in. */

const BASE64_OFFSETS = [0, 1, 2] as const;
const BITS = { byte: 8, base64: 6 } as const;

/** The characters that depend on `bytes` alone when `offset` other bytes stand before them. */
function base64At(bytes: Uint8Array, offset: number, encoding: "base64" | "base64url"): string {
  const encoded = Buffer.concat([Buffer.alloc(offset), bytes]).toString(encoding);
  const from = Math.ceil((offset * BITS.byte) / BITS.base64);
  const to = Math.floor(((offset + bytes.length) * BITS.byte) / BITS.base64);
  return encoded.slice(from, to);
}

/** The bytes themselves, lowercase hex, and base64 and base64url at each alignment. */
export function byteVariants(bytes: Uint8Array): Uint8Array[] {
  const base64 = BASE64_OFFSETS.flatMap((offset) => [base64At(bytes, offset, "base64"), base64At(bytes, offset, "base64url")]);
  const texts = new Set([Buffer.from(bytes).toString("hex"), ...base64]);
  return [bytes, ...[...texts].map((text) => Buffer.from(text, "latin1"))];
}

/** `byteVariants` of the text in UTF-8 and in UTF-16LE. */
export function needleVariants(text: string): Uint8Array[] {
  return [...byteVariants(Buffer.from(text, "utf8")), ...byteVariants(Buffer.from(text, "utf16le"))];
}

/** The indexes of the needles found. An empty needle would match everything, so it is refused. */
export function findNeedles(bytes: Uint8Array, needles: readonly Uint8Array[]): number[] {
  if (needles.some((needle) => needle.length === 0)) throw new Error("a needle is empty");
  const haystack = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return needles.flatMap((needle, index) => (haystack.includes(needle) ? [index] : []));
}

/** Every regular file under `dir`, as a path relative to it. */
export async function listFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true });
  return entries.filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name).slice(dir.length + 1)).sort();
}

export interface Hit {
  readonly file: string;
  readonly needleIndex: number;
}

export async function scanDir(dir: string, needles: readonly Uint8Array[]): Promise<Hit[]> {
  const hits: Hit[] = [];
  for (const file of await listFiles(dir)) {
    const found = findNeedles(await readFile(join(dir, file)), needles);
    hits.push(...found.map((needleIndex) => ({ file, needleIndex })));
  }
  return hits;
}
