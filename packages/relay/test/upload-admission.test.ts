/*
 * A snapshot upload is large and is held in memory, so the relay decides from the headers alone
 * whether to read it: well-formed and current auth headers of a key of the group, a rate token,
 * and a free slot.
 */
import { connect, type Socket } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { UPLOADS_IN_TOTAL } from "../src/http/upload-gate.ts";
import { signRequest, testKey, type TestKey } from "./helpers/signer.ts";
import { putSnapshot, snapshotBlob, snapshotPath } from "./helpers/snapshot.ts";
import { createGroup, errorCode, query, startTestRelay, type TestGroup, type TestRelay } from "./helpers/test-relay.ts";

const sockets: Socket[] = [];

afterEach(() => void sockets.splice(0).forEach((socket) => socket.destroy()));

interface Head {
  readonly headers?: Record<string, string>;
  readonly key?: TestKey;
  readonly skew?: number;
}

/** The signed headers of an upload of `n`, saying 1,000 bytes or more follow. */
function uploadHead(relay: TestRelay, group: TestGroup, n: number, { headers, key, skew = 0 }: Head = {}): string {
  const path = snapshotPath(group, n);
  const body = snapshotBlob({ group, n });
  const signed =
    headers ?? signRequest(key ?? group.device, { method: "PUT", path, body, timestamp: relay.now() + skew });
  const lines = Object.entries(signed).map(([name, value]) => `${name}: ${value}\r\n`);
  return `PUT ${path} HTTP/1.1\r\n${lines.join("")}content-length: 1000\r\n`;
}

/** Sends `request` and no more. `answer` resolves with the first bytes that come back. */
function open(relay: TestRelay, request: string): { socket: Socket; answer: Promise<string> } {
  const socket = connect(relay.relay.port, "127.0.0.1", () => socket.write(request));
  sockets.push(socket);
  socket.on("error", () => undefined);
  const answer = new Promise<string>((done) => socket.once("data", (chunk: Buffer) => done(chunk.toString())));
  return { socket, answer };
}

const headOnly = (relay: TestRelay, group: TestGroup, n: number, spec?: Head): Promise<string> =>
  open(relay, `${uploadHead(relay, group, n, spec)}\r\n`).answer;

/** An upload the relay has admitted and is waiting on: it asked for the body to be sent. */
async function stalled(relay: TestRelay, group: TestGroup, n = 1): Promise<Socket> {
  const client = open(relay, `${uploadHead(relay, group, n)}expect: 100-continue\r\n\r\n`);
  expect(await client.answer).toMatch(/^HTTP\/1\.1 100 /);
  return client.socket;
}

/** The slot comes back once the relay has noticed, so this asks until it does. */
const uploads = (relay: TestRelay, group: TestGroup, n: number) =>
  vi.waitFor(async () => expect((await putSnapshot(relay, group, n)).status).toBe(201), { timeout: 3_000, interval: 20 });

async function setup(config: Parameters<typeof startTestRelay>[0] = {}, deps?: Parameters<typeof startTestRelay>[2]) {
  const relay = await startTestRelay(config, undefined, deps);
  return { relay, group: await createGroup(relay) };
}

describe("refused on the headers, before any of the body", () => {
  it.each<readonly [string, (group: TestGroup) => Head]>([
    ["only the device header", (group) => ({ headers: { "facta-device": group.device.publicKey } })],
    ["a stale timestamp", () => ({ skew: -300_001 })],
    ["a timestamp from the future", () => ({ skew: 300_001 })],
    ["a key outside the group", () => ({ key: testKey("deviceB") })],
  ])("answers 401 to %s", async (_name, spec) => {
    const { relay, group } = await setup();
    expect(await headOnly(relay, group, 1, spec(group))).toMatch(/^HTTP\/1\.1 401 /);
  });

  it("answers 401 to a malformed nonce", async () => {
    const { relay, group } = await setup();
    const signed = signRequest(group.device, { method: "PUT", path: snapshotPath(group, 1), body: new Uint8Array(), timestamp: relay.now() });
    const headers = { ...signed, "facta-nonce": "short" };
    expect(await headOnly(relay, group, 1, { headers })).toMatch(/^HTTP\/1\.1 401 /);
  });

  it("takes a rate token of its own, which leaves the group's requests alone", async () => {
    const { relay, group } = await setup({ requestsPerMinute: 3 });
    // Admitted and then refused: nothing here proves the signature over the body.
    for (let i = 0; i < 3; i++) {
      const client = open(relay, `${uploadHead(relay, group, 1)}expect: 100-continue\r\n\r\n`);
      expect(await client.answer).toMatch(/^HTTP\/1\.1 100 /);
      const refused = new Promise<string>((done) => client.socket.once("data", (chunk: Buffer) => done(chunk.toString())));
      client.socket.write("x".repeat(1_000));
      expect(await refused).toMatch(/^HTTP\/1\.1 401 /);
    }
    const answer = await headOnly(relay, group, 1);
    expect(answer).toMatch(/^HTTP\/1\.1 429 /);
    expect(answer).toMatch(/\r\nretry-after: \d+\r\n/i);
    expect((await query(relay, group, group.device)).status).toBe(200);
  });
});

describe("uploads at once", () => {
  it("answers 429 with retry-after to a second upload of the group", async () => {
    const { relay, group } = await setup();
    await stalled(relay, group);
    const reply = await putSnapshot(relay, group, 2);
    expect([reply.status, errorCode(reply)]).toEqual([429, "rate-limited"]);
    expect(Number(reply.headers["retry-after"])).toBeGreaterThan(0);
  });

  it("takes four in all, and a fifth group waits for one of them to end", async () => {
    const { relay, group } = await setup();
    const others: TestGroup[] = [];
    for (let fill = 8; fill < 8 + UPLOADS_IN_TOTAL; fill++) others.push(await createGroup(relay, fill));
    const [fifth = group, ...rest] = others;
    const first = await stalled(relay, group);
    for (const each of rest) await stalled(relay, each);
    expect((await putSnapshot(relay, fifth, 1)).status).toBe(429);
    first.destroy();
    await uploads(relay, fifth, 1);
  });
});

describe("the slot is given back", () => {
  it("when the client disconnects", async () => {
    const { relay, group } = await setup();
    (await stalled(relay, group)).destroy();
    await uploads(relay, group, 2);
  });

  it("when the upload times out", async () => {
    const { relay, group } = await setup({}, { timeouts: { headersMs: 100, requestMs: 200, checkEveryMs: 20 } });
    await stalled(relay, group);
    await uploads(relay, group, 2);
  });

  it.each<readonly [string, number, (relay: TestRelay, group: TestGroup) => Promise<{ status: number }>]>([
    ["a bad signature", 401, (relay, group) => relay.send(group.device, "PUT", snapshotPath(group, 1), snapshotBlob({ group, n: 1 }), { "facta-signature": "A".repeat(86) })],
    ["a body that is no snapshot", 400, (relay, group) => putSnapshot(relay, group, 1, Buffer.from("made-up bytes"))],
    ["a body over the cap", 413, (relay, group) => putSnapshot(relay, group, 1, new Uint8Array(5_000))],
  ])("after %s", async (_name, status, send) => {
    const { relay, group } = await setup({ maxSnapshotBytes: 2_000 });
    expect((await send(relay, group)).status).toBe(status);
    expect((await putSnapshot(relay, group, 2)).status).toBe(201);
  });
});
