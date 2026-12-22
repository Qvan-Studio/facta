import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  checkContentType,
  checkHost,
  checkOrigin,
  checkProtocol,
  checkToken,
  readJsonBody,
} from "../../../src/daemon/http/guards.ts";
import { sendFailure } from "../../../src/daemon/http/respond.ts";
import { httpCall } from "../../helpers/http-client.ts";

const PORT = 4711;
const TOKEN = "a".repeat(43);

describe("checkHost", () => {
  it.each(["127.0.0.1:4711", "localhost:4711", "LOCALHOST:4711"])("accepts %s", (host) => {
    expect(checkHost({ host }, PORT)).toBeNull();
  });

  it.each([["evil.example:4711"], ["127.0.0.1:4712"], ["localhost"], ["127.0.0.1"], [""]])("rejects %j with 403 bad_host", (host) => {
    expect(checkHost({ host }, PORT)).toMatchObject({ status: 403, code: "bad_host" });
  });

  it("rejects a missing Host", () => {
    expect(checkHost({}, PORT)).toMatchObject({ status: 403, code: "bad_host" });
  });
});

describe("checkOrigin", () => {
  it("accepts an absent Origin and both own origins", () => {
    expect(checkOrigin({}, PORT)).toBeNull();
    expect(checkOrigin({ origin: "http://127.0.0.1:4711" }, PORT)).toBeNull();
    expect(checkOrigin({ origin: "http://localhost:4711" }, PORT)).toBeNull();
  });

  it.each(["https://evil.example", "null", "http://127.0.0.1:4712", "http://127.0.0.1:4711/x", ""])(
    "rejects %j with 403 bad_origin",
    (origin) => {
      expect(checkOrigin({ origin }, PORT)).toMatchObject({ status: 403, code: "bad_origin" });
    },
  );
});

describe("checkToken", () => {
  it("accepts the stored token", () => {
    expect(checkToken({ authorization: `Bearer ${TOKEN}` }, TOKEN)).toBeNull();
  });

  it.each([
    ["no header", {}],
    ["a wrong token", { authorization: `Bearer ${"b".repeat(43)}` }],
    ["a token of the wrong length", { authorization: "Bearer short" }],
    ["another scheme", { authorization: `Basic ${TOKEN}` }],
    ["an empty token", { authorization: "Bearer " }],
  ])("rejects %s with 401 unauthorized", (_name, headers) => {
    expect(checkToken(headers, TOKEN)).toMatchObject({ status: 401, code: "unauthorized" });
  });
});

describe("checkProtocol", () => {
  it("accepts an absent header and the same major", () => {
    expect(checkProtocol({}, "1.0")).toBeNull();
    expect(checkProtocol({ "facta-protocol": "1.7" }, "1.0")).toBeNull();
  });

  it("rejects another major with 409 protocol_mismatch that names facta upgrade", () => {
    const failure = checkProtocol({ "facta-protocol": "2.0" }, "1.0");
    expect(failure).toMatchObject({ status: 409, code: "protocol_mismatch" });
    expect(failure?.message).toContain("facta upgrade");
  });
});

describe("checkContentType", () => {
  it("accepts application/json with parameters", () => {
    expect(checkContentType({ "content-type": "application/json" })).toBeNull();
    expect(checkContentType({ "content-type": "application/json; charset=utf-8" })).toBeNull();
  });

  it.each([{ "content-type": "text/plain" }, {}])("rejects %j with 415", (headers) => {
    expect(checkContentType(headers)).toMatchObject({ status: 415 });
  });
});

describe("readJsonBody", () => {
  const Schema = z.strictObject({ query: z.string().min(1), nested: z.strictObject({ n: z.number() }).optional() });
  const servers: Server[] = [];
  afterEach(async () => {
    await Promise.all(servers.splice(0).map((s) => new Promise((resolve) => s.close(resolve))));
  });

  async function serve(maxBytes: number): Promise<number> {
    const server = createServer((req, res) => {
      void readJsonBody(req, Schema, maxBytes).then((result) => {
        if (result.ok) {
          res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(result.value));
        } else {
          sendFailure(res, result.failure);
        }
      });
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    return (server.address() as AddressInfo).port;
  }

  it("returns the parsed value", async () => {
    const port = await serve(1024);
    const res = await httpCall({ port, method: "POST", body: { query: "pnpm" } });
    expect(res).toMatchObject({ status: 200, json: { query: "pnpm" } });
  });

  it("rejects a declared Content-Length over the limit with 413", async () => {
    const port = await serve(16);
    const res = await httpCall({ port, method: "POST", body: JSON.stringify({ query: "x".repeat(64) }) });
    expect(res.status).toBe(413);
  });

  it("rejects a streamed body over the limit with 413", async () => {
    const port = await serve(16);
    const res = await httpCall({
      port,
      method: "POST",
      headers: { "transfer-encoding": "chunked" },
      body: JSON.stringify({ query: "x".repeat(64) }),
    });
    expect(res.status).toBe(413);
  });

  it("rejects text/plain with 415", async () => {
    const port = await serve(1024);
    const res = await httpCall({ port, method: "POST", headers: { "content-type": "text/plain" }, body: "{}" });
    expect(res.status).toBe(415);
  });

  it("rejects malformed JSON with 400 invalid_json", async () => {
    const port = await serve(1024);
    const res = await httpCall({ port, method: "POST", body: "{not json" });
    expect(res).toMatchObject({ status: 400, json: { error: { code: "invalid_json" } } });
  });

  it("rejects a schema failure with 400 invalid_body listing paths and codes, never values", async () => {
    const port = await serve(1024);
    const res = await httpCall({ port, method: "POST", body: { query: "ok", nested: { n: "secret-value" } } });
    expect(res.status).toBe(400);
    expect(res.json).toMatchObject({
      error: { code: "invalid_body", issues: [{ path: "nested.n", code: "invalid_type" }] },
    });
    expect(res.text).not.toContain("secret-value");
  });
});
