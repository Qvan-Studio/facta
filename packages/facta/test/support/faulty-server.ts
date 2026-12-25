import http, { type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach } from "vitest";

/* Real HTTP servers that misbehave on the wire, as a slow or cut connection looks to a client. */

type Handler = (req: IncomingMessage, res: ServerResponse) => void;

/** Starts one per call on port 0, all closed after the test. Call inside `describe`. */
export function useFaultyServers(): (handler: Handler) => Promise<{ url: string; hits: () => number }> {
  const running: http.Server[] = [];
  afterEach(() => {
    for (const server of running.splice(0)) {
      server.closeAllConnections();
      server.close();
    }
  });
  return async (handler) => {
    let hits = 0;
    const server = http.createServer((req, res) => {
      hits += 1;
      handler(req, res);
    });
    running.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    return { url: `http://127.0.0.1:${port}`, hits: () => hits };
  };
}

const PROMISED = 100_000;

/** Sends a part of the answer and then nothing. */
export const stalls: Handler = (_req, res) => {
  res.writeHead(200, { "content-length": String(PROMISED) });
  res.write("x".repeat(1000));
};

/** Keeps sending, far too slowly to finish. */
export const trickles: Handler = (_req, res) => {
  res.writeHead(200, { "content-length": String(PROMISED) });
  const timer = setInterval(() => res.write("x"), 10);
  res.on("close", () => clearInterval(timer));
};

/** Drops the connection half way through the answer. */
export const cutsAnswer: Handler = (_req, res) => {
  res.writeHead(200, { "content-length": String(PROMISED) });
  res.write("x".repeat(1000), () => res.socket?.destroy());
};

/** Drops the connection while the request body is still coming. */
export const cutsUpload: Handler = (req) => {
  req.once("data", () => req.socket.destroy());
};

/** Reads nothing and answers nothing. */
export const silent: Handler = () => undefined;
