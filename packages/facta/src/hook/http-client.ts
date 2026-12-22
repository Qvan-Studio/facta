import { request, type IncomingMessage } from "node:http";
import { IPC_PROTOCOL_VERSION } from "../ipc/version.ts";

/* One loopback POST over node:http: `fetch` costs more at startup, which every prompt pays. */

export const MAX_RESPONSE_BYTES = 65_536;

export interface PostResult {
  status: number;
  json: unknown; // undefined when the body is not JSON
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function readResponse(res: IncomingMessage): Promise<PostResult> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    res.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size <= MAX_RESPONSE_BYTES) return void chunks.push(chunk);
      reject(new RangeError("response too large"));
      res.destroy();
    });
    res.on("end", () => resolve({ status: res.statusCode ?? 0, json: parseJson(Buffer.concat(chunks).toString("utf8")) }));
    res.on("error", reject);
    // After `end` this is a no-op; before it, the response was cut off.
    res.on("close", () => reject(new Error("response cut off")));
  });
}

/** Posts `body` to the daemon on 127.0.0.1. Rejects on a connection error or abort. */
export function postJson(port: number, path: string, token: string, body: unknown, signal: AbortSignal): Promise<PostResult> {
  const payload = JSON.stringify(body);
  const headers = {
    host: `127.0.0.1:${port}`,
    authorization: `Bearer ${token}`,
    "content-type": "application/json",
    "content-length": Buffer.byteLength(payload),
    "facta-protocol": IPC_PROTOCOL_VERSION,
  };
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path, method: "POST", headers, agent: false, signal }, (res) => {
      readResponse(res).then(resolve, reject);
    });
    req.on("error", reject);
    req.end(payload);
  });
}
