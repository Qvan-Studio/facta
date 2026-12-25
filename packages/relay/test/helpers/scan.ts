/*
 * The marker scanner: looks for a plaintext marker in files and log lines, in every form a leak
 * could plausibly take (UTF-8, UTF-16LE, and base64 and base64url of both at all 3 alignments).
 */
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

/** The base64 characters that depend only on `bytes`, when `offset` unknown bytes precede them. */
function alignedBase64(bytes: Buffer, offset: number, encoding: "base64" | "base64url"): string {
  const padded = Buffer.concat([Buffer.alloc(offset), bytes]);
  const start = offset === 0 ? 0 : offset + 1;
  return padded.toString(encoding).slice(start, Math.floor((padded.length * 4) / 3));
}

export function needles(marker: string): Buffer[] {
  const forms = [Buffer.from(marker, "utf8"), Buffer.from(marker, "utf16le")];
  const encoded = forms.flatMap((bytes) =>
    (["base64", "base64url"] as const).flatMap((encoding) =>
      [0, 1, 2].map((offset) => Buffer.from(alignedBase64(bytes, offset, encoding))),
    ),
  );
  return [...forms, ...encoded];
}

export const containsMarker = (haystack: Buffer, marker: string): boolean =>
  needles(marker).some((needle) => haystack.includes(needle));

export async function listFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true, recursive: true });
  return entries.filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name));
}

/** The files under `dir`, and the pseudo-file "logs", that contain the marker. */
export async function scanForMarker(dir: string, logs: readonly string[], marker: string): Promise<string[]> {
  const found: string[] = [];
  for (const file of await listFiles(dir)) {
    if (containsMarker(await readFile(file), marker)) found.push(file);
  }
  if (containsMarker(Buffer.from(logs.join("\n")), marker)) found.push("logs");
  return found;
}
