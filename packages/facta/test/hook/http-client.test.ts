import { createServer, type IncomingHttpHeaders, type RequestListener, type Server } from "node:http";
import type { AddressInfo } from "node:net";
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
