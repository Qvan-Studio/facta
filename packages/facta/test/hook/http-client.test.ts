import { createServer, type IncomingHttpHeaders, type RequestListener, type Server } from "node:http";
import { createServer as createRawServer, type AddressInfo, type Server as RawServer, type Socket } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { MAX_RESPONSE_BYTES, postJson } from "../../src/hook/http-client.ts";

describe("postJson", () => {
  const servers: Server[] = [];
  afterEach(async () => {
    for (const server of servers.splice(0)) {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  async function serve(listener: RequestListener): Promise<number> {
    const server = createServer(listener);
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    return (server.address() as AddressInfo).port;
  }

  const rawServers: RawServer[] = [];
  const sockets: Socket[] = [];
  afterEach(async () => {
    for (const socket of sockets.splice(0)) socket.destroy();
    for (const server of rawServers.splice(0)) await new Promise((resolve) => server.close(resolve));
  });

  /** A server that answers with these bytes, whatever HTTP makes of them. */
  async function serveRaw(answer: (socket: Socket) => void): Promise<number> {
    const server = createRawServer((socket) => {
      sockets.push(socket);
      socket.on("error", () => undefined);
      socket.once("data", () => answer(socket));
    });
    rawServers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    return (server.address() as AddressInfo).port;
  }

  /** Writes each part on its own, so that the client gets the answer in pieces. */
  const inPieces = (parts: readonly Buffer[]) => (socket: Socket): void => {
    const [next, ...rest] = parts;
    if (next === undefined) return void socket.end();
    socket.write(next);
    setTimeout(() => inPieces(rest)(socket), 10);
  };

  const live = (): AbortSignal => new AbortController().signal;

  it("posts the body with the token and the protocol version, and no Origin", async () => {
    let seen: { url?: string | undefined; method?: string | undefined; headers: IncomingHttpHeaders; body: string } | undefined;
    const port = await serve((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        seen = { url: req.url, method: req.method, headers: req.headers, body: Buffer.concat(chunks).toString("utf8") };
        res.end('{"additionalContext":"héllo"}');
      });
    });
    const answer = await postJson(port, "/hooks/prompt", "tok", { prompt: "héllo" }, live());
    expect(answer).toEqual({ status: 200, json: { additionalContext: "héllo" } });
    expect(seen).toMatchObject({ url: "/hooks/prompt", method: "POST", body: '{"prompt":"héllo"}' });
    expect(seen?.headers).toMatchObject({
      host: `127.0.0.1:${port}`,
      authorization: "Bearer tok",
      "content-type": "application/json",
      "facta-protocol": "1.0",
    });
    expect(seen?.headers.origin).toBeUndefined();
  });

  it("gives json undefined for a body that is not JSON", async () => {
    const port = await serve((_req, res) => void res.writeHead(500).end("oops"));
    expect(await postJson(port, "/x", "tok", {}, live())).toEqual({ status: 500, json: undefined });
  });

  it("rejects a response over the cap", async () => {
    const port = await serve((_req, res) => void res.end("x".repeat(MAX_RESPONSE_BYTES + 1)));
    await expect(postJson(port, "/x", "tok", {}, live())).rejects.toThrow("too large");
  });

  it("rejects a response that is cut off", async () => {
    const port = await serve((_req, res) => {
      res.writeHead(200, { "content-length": "100" });
      res.write("{");
      setImmediate(() => res.destroy());
    });
    await expect(postJson(port, "/x", "tok", {}, live())).rejects.toThrow();
  });

  it("puts together an answer split inside its headers and inside a character", async () => {
    const body = Buffer.from('{"a":"é"}');
    const answer = Buffer.concat([Buffer.from(`HTTP/1.1 200 OK\r\ncontent-length: ${body.length}\r\n\r\n`), body]);
    const inHeaders = 20;
    const inCharacter = answer.indexOf(0xc3) + 1;
    const parts = [answer.subarray(0, inHeaders), answer.subarray(inHeaders, inCharacter), answer.subarray(inCharacter)];
    const port = await serveRaw(inPieces(parts));
    expect(await postJson(port, "/x", "tok", {}, live())).toEqual({ status: 200, json: { a: "é" } });
  });

  it("gives json undefined for an answer without a content-length", async () => {
    const port = await serveRaw((socket) => void socket.end('HTTP/1.1 200 OK\r\n\r\n{"a":1}'));
    expect(await postJson(port, "/x", "tok", {}, live())).toEqual({ status: 200, json: undefined });
  });

  it("rejects headers that never end once they are over the cap", async () => {
    // The connection stays open: only the cap can end this.
    const port = await serveRaw((socket) => void socket.write(`HTTP/1.1 200 OK\r\nx-made-up: ${"x".repeat(MAX_RESPONSE_BYTES + 9000)}`));
    await expect(postJson(port, "/x", "tok", {}, live())).rejects.toThrow("too large");
  });

  it.each([
    ["headers that stop half way", "HTTP/1.1 200 OK\r\ncontent-le"],
    ["no answer at all", ""],
    ["a body shorter than declared", "HTTP/1.1 200 OK\r\ncontent-length: 100\r\n\r\n{"],
  ])("rejects %s with the code FACTA_HOOK_DEBUG has always shown", async (_name, answer) => {
    const port = await serveRaw((socket) => void socket.end(answer));
    await expect(postJson(port, "/x", "tok", {}, live())).rejects.toMatchObject({ name: "Error", code: "ECONNRESET" });
  });

  const complete = 'HTTP/1.1 401 Unauthorized\r\ncontent-length: 7\r\n\r\n{"a":1}';

  /** Writes the answer, then resets once the client has had time to read it. */
  const thenReset = (answer: string) => (socket: Socket): void => {
    socket.write(answer, () => setTimeout(() => socket.resetAndDestroy(), 20));
  };

  it("uses a complete answer when the connection is then reset", async () => {
    const port = await serveRaw(thenReset(complete));
    expect(await postJson(port, "/x", "tok", {}, live())).toEqual({ status: 401, json: { a: 1 } });
  });

  it("does not wait for the connection to close after a complete answer", async () => {
    const port = await serveRaw((socket) => void socket.write(complete));
    expect(await postJson(port, "/x", "tok", {}, AbortSignal.timeout(1_000))).toEqual({ status: 401, json: { a: 1 } });
  });

  it.each([
    ["inside the headers", complete.slice(0, 30)],
    ["inside the body", complete.slice(0, -1)],
    ["after headers that declare no length", "HTTP/1.1 200 OK\r\n\r\n{}"],
  ])("rejects an answer reset %s", async (_name, answer) => {
    const port = await serveRaw(thenReset(answer));
    await expect(postJson(port, "/x", "tok", {}, live())).rejects.toMatchObject({ code: "ECONNRESET" });
  });

  it.each([
    ["token", "/x", "tok\nx-injected: 1"],
    ["path", "/x HTTP/1.1\r\nx-injected: 1", "tok"],
  ])("sends nothing when the %s holds a line break", async (_name, path, token) => {
    let requests = 0;
    const port = await serve((_req, res) => {
      requests += 1;
      res.end("{}");
    });
    await expect(postJson(port, path, token, {}, live())).rejects.toThrow("line break");
    expect(requests).toBe(0);
  });

  it("sends nothing when the signal has already aborted", async () => {
    let requests = 0;
    const port = await serve((_req, res) => {
      requests += 1;
      res.end("{}");
    });
    await expect(postJson(port, "/x", "tok", {}, AbortSignal.abort())).rejects.toThrow();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(requests).toBe(0);
  });

  it("rejects and closes the connection on abort", async () => {
    let closed: () => void = () => undefined;
    const gone = new Promise<void>((resolve) => (closed = resolve));
    const controller = new AbortController();
    const port = await serve((req, res) => {
      res.once("close", closed);
      req.resume();
      controller.abort();
    });
    await expect(postJson(port, "/x", "tok", {}, controller.signal)).rejects.toThrow();
    await gone;
  });
});
