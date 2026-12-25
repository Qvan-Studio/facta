import type { IncomingMessage } from "node:http";
import { RelayError } from "../errors.ts";

const tooLarge = (): RelayError => new RelayError("payload-too-large", "The request body is too large");
// The client went away: its doing, not a relay failure.
const cutOff = (): RelayError => new RelayError("invalid-request", "The request body was cut off");

const ignore = (): void => undefined;

/**
 * The raw bytes, at most `cap`. Over the cap it rejects and stops reading. A body that ends early
 * drops its chunks and listeners first: the upload slot is given back while the request lives on.
 */
export function readBody(req: IncomingMessage, cap: number): Promise<Uint8Array> {
  if (Number(req.headers["content-length"] ?? 0) > cap) return Promise.reject(tooLarge());
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const abandon = (error: RelayError): void => {
      chunks.length = 0;
      req.off("data", onData).off("end", onEnd).off("error", onError).off("close", onClose);
      req.on("error", ignore); // a later one must still have a listener
      reject(error);
    };
    const onData = (chunk: Buffer): void => {
      size += chunk.length;
      if (size <= cap) {
        chunks.push(chunk);
        return;
      }
      req.pause();
      abandon(tooLarge());
    };
    const onEnd = (): void => {
      const body = Buffer.concat(chunks);
      chunks.length = 0; // the listeners outlive the body: the upload would be held twice
      resolve(body);
    };
    const onError = (): void => abandon(cutOff()); // ECONNRESET, emitted before "close"
    const onClose = (): void => {
      if (!req.complete) abandon(cutOff());
    };
    req.on("data", onData).on("end", onEnd).on("error", onError).on("close", onClose);
  });
}
