import { Socket } from "node:net";
import { IPC_PROTOCOL_VERSION } from "../ipc/version.ts";

/*
 * One loopback POST to our own daemon over a plain socket: loading `node:http` alone costs about
 * 14 ms, which every prompt would pay. Not a general HTTP client: no chunked bodies, redirects or
 * keep-alive.
 */

export const MAX_RESPONSE_BYTES = 65_536;
const MAX_HEADER_BYTES = 8_192;
const HEADER_END = "\r\n\r\n";

export interface PostResult {
  status: number;
  json: unknown; // undefined when the body is not JSON, or its length is not declared
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** With the code `node:http` gave it, which is what `FACTA_HOOK_DEBUG` prints. */
const cutOff = (): Error => Object.assign(new Error("response cut off"), { code: "ECONNRESET" });

const declaredLength = (head: string): string | undefined => /^content-length:[ \t]*(\d+)[ \t]*$/im.exec(head)?.[1];

/** Whether the headers and the declared bytes of body are all in, so there is nothing to wait for. */
function isComplete(answer: Buffer): boolean {
  const end = answer.indexOf(HEADER_END);
  if (end === -1) return false;
  const declared = declaredLength(answer.toString("latin1", 0, end));
  return Number(declared) === answer.length - end - HEADER_END.length;
}

/** A complete answer, or all there was when the daemon closed the connection. */
function parseAnswer(answer: Buffer): PostResult {
  const end = answer.indexOf(HEADER_END);
  if (end === -1) throw cutOff();
  const head = answer.toString("latin1", 0, end);
  const status = /^HTTP\/1\.[01] (\d{3})/.exec(head)?.[1];
  if (status === undefined) throw new Error("not an HTTP response");
  const body = answer.subarray(end + HEADER_END.length);
  if (body.length > MAX_RESPONSE_BYTES) throw new RangeError("response too large");
  const declared = declaredLength(head);
  if (declared === undefined) return { status: Number(status), json: undefined };
  if (body.length !== Number(declared)) throw cutOff();
  return { status: Number(status), json: parseJson(body.toString("utf8")) };
}

function requestText(port: number, path: string, token: string, body: unknown): string {
  const payload = JSON.stringify(body);
  const head = [
    `POST ${path} HTTP/1.1`,
    `host: 127.0.0.1:${port}`,
    `authorization: Bearer ${token}`,
    "content-type: application/json",
    `content-length: ${Buffer.byteLength(payload)}`,
    `facta-protocol: ${IPC_PROTOCOL_VERSION}`,
    "connection: close",
  ];
  return `${head.join("\r\n")}${HEADER_END}${payload}`;
}

function exchange(port: number, text: string, signal: AbortSignal): Promise<PostResult> {
  return new Promise((resolve, reject) => {
    const socket = new Socket({ signal });
    const chunks: Buffer[] = [];
    let size = 0;
    const settle = (answer: Buffer): void => {
      try {
        resolve(parseAnswer(answer));
      } catch (error) {
        reject(error);
      }
    };
    socket.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_RESPONSE_BYTES + MAX_HEADER_BYTES) {
        reject(new RangeError("response too large"));
        return void socket.destroy();
      }
      chunks.push(chunk);
      // Not left to `end`: a reset may come instead, when the daemon did not read the request.
      const answer = Buffer.concat(chunks);
      if (!isComplete(answer)) return;
      settle(answer);
      socket.destroy();
    });
    socket.on("end", () => settle(Buffer.concat(chunks)));
    socket.on("error", reject);
    // Once the answer is settled this is a no-op; before that, it was cut off.
    socket.on("close", () => reject(cutOff()));
    socket.connect(port, "127.0.0.1");
    socket.write(text); // no `end`: the daemon closes the connection after its answer
  });
}

/** Posts `body` to the daemon on 127.0.0.1. Rejects on a connection error or abort. */
export async function postJson(port: number, path: string, token: string, body: unknown, signal: AbortSignal): Promise<PostResult> {
  // A line break would add headers of its own.
  if (/[\r\n]/.test(`${path}${token}`)) throw new Error("a line break in the request");
  signal.throwIfAborted();
  return exchange(port, requestText(port, path, token, body), signal);
}
