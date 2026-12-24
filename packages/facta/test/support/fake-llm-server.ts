import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach } from "vitest";

/*
 * A stand-in for a model endpoint on 127.0.0.1: it records every request and answers from a
 * scripted queue. No test talks to a real provider.
 */

export type Reply =
  | { readonly status: number; readonly body: unknown; readonly headers?: Record<string, string> }
  | "hang" // never answers
  | "close"; // drops the connection

export interface Recorded {
  readonly method: string;
  readonly path: string;
  readonly headers: IncomingMessage["headers"];
  readonly raw: string;
  readonly body: unknown;
}

export interface FakeLlm {
  readonly url: string;
  readonly requests: readonly Recorded[];
  reply(...replies: Reply[]): void;
}

/** A successful Ollama `/api/chat` answer carrying `content`. */
export const ollamaReply = (content: string, doneReason = "stop"): Reply => ({
  status: 200,
  body: { model: "made-up", message: { role: "assistant", content }, done: true, done_reason: doneReason },
});

/** A successful `/chat/completions` answer carrying `content`. */
export const openAiReply = (content: string | null, refusal: string | null = null, finishReason = "stop"): Reply => ({
  status: 200,
  body: { choices: [{ index: 0, message: { role: "assistant", content, refusal }, finish_reason: finishReason }] },
});

export const factsAnswer = (...facts: unknown[]): string => JSON.stringify({ facts });

function readAll(request: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let raw = "";
    request.setEncoding("utf8");
    request.on("data", (chunk: string) => (raw += chunk));
    request.on("end", () => resolve(raw));
    request.on("error", reject);
  });
}

function send(response: ServerResponse, reply: Reply): void {
  if (reply === "hang") return;
  if (reply === "close") return void response.socket?.destroy();
  response.writeHead(reply.status, { "content-type": "application/json", ...reply.headers });
  response.end(typeof reply.body === "string" ? reply.body : JSON.stringify(reply.body));
}

/** Starts fake servers and closes them after each test. Call inside `describe`. */
export function useFakeLlm(): () => Promise<FakeLlm> {
  const closers: (() => Promise<void>)[] = [];
  afterEach(async () => {
    await Promise.all(closers.splice(0).map((close) => close()));
  });
  return async () => {
    const requests: Recorded[] = [];
    const queue: Reply[] = [];
    const server = createServer((request, response) => {
      void readAll(request).then((raw) => {
        const { method = "", url = "", headers } = request;
        requests.push({ method, path: url, headers, raw, body: raw === "" ? null : (JSON.parse(raw) as unknown) });
        send(response, queue.shift() ?? { status: 500, body: { error: "no scripted reply" } });
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    closers.push(
      () =>
        new Promise((resolve) => {
          server.closeAllConnections();
          server.close(() => resolve());
        }),
    );
    const { port } = server.address() as AddressInfo;
    return { url: `http://127.0.0.1:${port}`, requests, reply: (...replies) => void queue.push(...replies) };
  };
}
