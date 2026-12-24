/*
 * What happens to a connection after the relay refused it: it is closed, whatever the client does,
 * and a client that is still uploading gets the answer rather than a reset.
 */
import { mkdir, rm } from "node:fs/promises";
import { connect, type Socket } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { blobPath } from "../src/storage/blob-files.ts";
import { groupId, makeHeader, opId, signRequest } from "./helpers/signer.ts";
import { createGroup, push, startTestRelay, type TestRelay } from "./helpers/test-relay.ts";

const bodyPath = `/v1/groups/${groupId(1)}/bodies/${opId(1)}/content`;
const sockets: Socket[] = [];

afterEach(() => void sockets.splice(0).forEach((socket) => socket.destroy()));

/** A client that never closes its own side. `answer` resolves with the first bytes it receives. */
function halfOpenClient(relay: TestRelay, request: string): { socket: Socket; answer: Promise<string> } {
  const socket = connect({ port: relay.relay.port, host: "127.0.0.1", allowHalfOpen: true }, () => socket.write(request));
  sockets.push(socket);
  socket.on("error", () => undefined);
  const answer = new Promise<string>((resolve) => socket.once("data", (chunk: Buffer) => resolve(chunk.toString())));
  return { socket, answer };
}

const expectNoConnections = (relay: TestRelay, withinMs = 3_000) =>
  vi.waitFor(async () => expect(await relay.relay.connections()).toBe(0), { timeout: withinMs, interval: 20 });

const fast = { headersMs: 100, requestMs: 200, checkEveryMs: 20 };

describe("a request that times out", () => {
  it.each([
    ["unfinished headers", "GET / HTTP/1.1\r\nx: "],
    ["a stalled body", `PUT ${bodyPath} HTTP/1.1\r\ncontent-length: 500\r\n\r\nab`],
  ])("answers 408 and drops the socket of a half-open client with %s", async (_name, request) => {
    const relay = await startTestRelay({}, undefined, { timeouts: fast });
    const client = halfOpenClient(relay, request);
    expect(await client.answer).toMatch(/^HTTP\/1\.1 408 /);
    await expectNoConnections(relay);
  });

  it("logs the 408 it sent for a stalled body", async () => {
    const relay = await startTestRelay({}, undefined, { timeouts: fast });
    const client = halfOpenClient(relay, `PUT ${bodyPath} HTTP/1.1\r\ncontent-length: 500\r\n\r\nab`);
    expect(await client.answer).toMatch(/^HTTP\/1\.1 408 /);
    await vi.waitFor(() => expect(relay.logs.join("\n")).toContain('"msg":"request"'));
    expect(relay.logs.join("\n")).toContain('"status":408');
    expect(relay.logs.join("\n")).not.toContain('"level":"error"');
  });
});

describe("an upload over the cap", () => {
  const head = (length: number): string => `PUT ${bodyPath} HTTP/1.1\r\ncontent-length: ${length}\r\n\r\n`;

  it("answers 413, not a reset, to a client that sends the whole body first", async () => {
    const relay = await startTestRelay({ maxBodyBytes: 1024 });
    const body = new Uint8Array(3_000_000);
    for (let i = 0; i < 20; i++) {
      const reply = await relay.raw({ method: "PUT", path: bodyPath, body });
      expect(reply.status).toBe(413);
    }
  });

  it("closes after the linger time when the client sends nothing more", async () => {
    const relay = await startTestRelay({ maxBodyBytes: 1024 }, undefined, { timeouts: { lingerMs: 200 } });
    const client = halfOpenClient(relay, head(5_000));
    expect(await client.answer).toMatch(/^HTTP\/1\.1 413 /);
    expect(await relay.relay.connections()).toBe(1); // still lingering
    await expectNoConnections(relay);
  });

  it("closes after the linger byte limit when the client keeps sending", async () => {
    const relay = await startTestRelay({ maxBodyBytes: 1024 }, undefined, { timeouts: { lingerMs: 60_000 } });
    const client = halfOpenClient(relay, head(64_000_000));
    expect(await client.answer).toMatch(/^HTTP\/1\.1 413 /);
    client.socket.write(new Uint8Array(1_000_000));
    expect(await relay.relay.connections()).toBe(1); // under the limit
    client.socket.write(new Uint8Array(12_000_000));
    await expectNoConnections(relay);
  });
});

describe("a client that disconnects during an upload", () => {
  it("is logged as a refused request, not as a relay error", async () => {
    const relay = await startTestRelay();
    const client = halfOpenClient(relay, `PUT ${bodyPath} HTTP/1.1\r\ncontent-length: 500\r\n\r\nab`);
    await vi.waitFor(async () => expect(await relay.relay.connections()).toBe(1));
    await new Promise((resolve) => setTimeout(resolve, 50)); // the handler is now reading the body
    client.socket.destroy();
    await vi.waitFor(() => expect(relay.logs.join("\n")).toContain('"msg":"request"'));
    expect(relay.logs.join("\n")).not.toContain('"level":"error"');
    expect(relay.logs.join("\n")).toContain('"status":400');
  });
});

/** A group with one stored content part, large enough that it cannot all sit in socket buffers. */
async function storedBody() {
  const content = Buffer.alloc(20_000_000, 1);
  const relay = await startTestRelay({ maxBodyBytes: content.length });
  const group = await createGroup(relay);
  const header = makeHeader({ group: group.id, n: 3, author: group.device, content });
  expect((await push(relay, group, group.device, [header])).status).toBe(200);
  const url = `${group.path}/bodies/${opId(3)}/content`;
  expect((await relay.send(group.device, "PUT", url, content)).status).toBe(200);
  relay.logs.splice(0);
  return { relay, group, url };
}

const lastRequestLog = async (relay: TestRelay): Promise<string> => {
  await vi.waitFor(() => expect(relay.logs.join("\n")).toContain('"msg":"request"'));
  return relay.logs.join("\n");
};

describe("a download that does not finish", () => {
  it("is not a relay error when the client disconnects", async () => {
    const { relay, group, url } = await storedBody();
    const signed = signRequest(group.device, { method: "GET", path: url, body: new Uint8Array(), timestamp: relay.now() });
    const lines = Object.entries(signed).map(([name, value]) => `${name}: ${value}\r\n`);
    const client = halfOpenClient(relay, `GET ${url} HTTP/1.1\r\n${lines.join("")}\r\n`);
    expect(await client.answer).toMatch(/^HTTP\/1\.1 200 /);
    client.socket.destroy();
    const logs = await lastRequestLog(relay);
    expect(logs).not.toContain('"level":"error"');
    expect(logs).toContain('"status":200');
  });

  it("is a relay error when the file cannot be read", async () => {
    const { relay, group, url } = await storedBody();
    const path = blobPath(relay.dataDir, group.id, opId(3), "content");
    await rm(path);
    await mkdir(path); // opens like a file, and reading it fails
    await expect(relay.send(group.device, "GET", url)).rejects.toThrow();
    expect(await lastRequestLog(relay)).toContain('"level":"error"');
  });
});
