import type { IncomingMessage } from "node:http";
import { RelayError } from "../errors.ts";

const tooLarge = (): RelayError => new RelayError("payload-too-large", "The request body is too large");

/** The raw bytes, at most `cap`. Over the cap it rejects and stops reading. */
export function readBody(req: IncomingMessage, cap: number): Promise<Uint8Array> {
  if (Number(req.headers["content-length"] ?? 0) > cap) return Promise.reject(tooLarge());
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const onData = (chunk: Buffer): void => {
      size += chunk.length;
      if (size <= cap) {
        chunks.push(chunk);
        return;
      }
      req.off("data", onData);
      req.pause();
      reject(tooLarge());
    };
    req.on("data", onData);
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
    req.on("close", () => {
      if (!req.complete) reject(new RelayError("invalid-request", "The request body was cut off"));
    });
  });
}
