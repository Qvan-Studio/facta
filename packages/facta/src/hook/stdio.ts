import type { Readable, Writable } from "node:stream";

/** The whole stream as UTF-8, decoded once. Rejects past `maxBytes` or on abort, and destroys it. */
export function readAll(stream: Readable, maxBytes: number, signal: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const fail = (error: unknown): void => {
      reject(error);
      stream.destroy();
    };
    signal.addEventListener("abort", () => fail(signal.reason), { once: true });
    stream.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxBytes) fail(new RangeError("stdin too large"));
      else chunks.push(chunk);
    });
    stream.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    stream.on("error", reject);
  });
}

/**
 * Resolves once the write has flushed, or failed (EPIPE when the reader is gone). Pipe writes can be
 * asynchronous, so exiting before this would cut the output.
 */
export function writeAll(stream: Writable, text: string): Promise<void> {
  return new Promise((resolve) => {
    stream.on("error", () => resolve());
    stream.write(text, () => resolve());
  });
}
