import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, rename, rm, stat } from "node:fs/promises";
import { once } from "node:events";
import { join } from "node:path";
import { Readable } from "node:stream";
import type { ReadableStream as WebReadableStream } from "node:stream/web";

export interface DatasetFile {
  url: string;
  fileName: string;
  bytes: number;
  sha256: string;
}

async function hashFile(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

async function isVerified(file: DatasetFile, path: string): Promise<boolean> {
  const info = await stat(path).catch(() => null);
  if (info === null || info.size !== file.bytes) return false;
  return (await hashFile(path)) === file.sha256;
}

/** Streams the response into `partial`, returning the byte count and SHA-256 seen. */
async function download(url: string, partial: string): Promise<{ bytes: number; sha256: string }> {
  const response = await fetch(url);
  if (!response.ok || response.body === null) {
    throw new Error(`Download failed: ${url} responded ${response.status} ${response.statusText}`);
  }
  const hash = createHash("sha256");
  const out = createWriteStream(partial);
  let bytes = 0;
  try {
    for await (const chunk of Readable.fromWeb(response.body as WebReadableStream<Uint8Array>)) {
      const data = chunk as Buffer;
      hash.update(data);
      bytes += data.length;
      if (!out.write(data)) await once(out, "drain");
    }
    out.end();
    await once(out, "finish");
  } catch (error) {
    out.destroy();
    throw error;
  }
  return { bytes, sha256: hash.digest("hex") };
}

/**
 * Makes sure `<cacheDir>/<fileName>` exists and matches the pinned size and SHA-256, downloading
 * it when needed, and returns its path. A verified file makes no network request. On any error
 * or mismatch nothing is left in the cache from this attempt (no `.partial`).
 */
export async function ensureVerifiedFile(file: DatasetFile, cacheDir: string): Promise<string> {
  const path = join(cacheDir, file.fileName);
  if (await isVerified(file, path)) return path;
  await mkdir(cacheDir, { recursive: true });
  const partial = `${path}.partial`;
  try {
    const got = await download(file.url, partial);
    if (got.bytes !== file.bytes) {
      throw new Error(`Size mismatch for ${file.fileName}: expected ${file.bytes} bytes, got ${got.bytes}`);
    }
    if (got.sha256 !== file.sha256) {
      throw new Error(`SHA-256 mismatch for ${file.fileName}: expected ${file.sha256}, got ${got.sha256}`);
    }
    await rename(partial, path);
    return path;
  } catch (error) {
    await rm(partial, { force: true });
    throw error;
  }
}
