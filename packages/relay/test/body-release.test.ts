/*
 * What readBody no longer needs it lets go of. A body that ends early keeps nothing: the relay gives the upload slot back at once, so whatever
 * was buffered must be free by then, even while a refused socket is still open.
 */
import type { IncomingMessage } from "node:http";
import { connect } from "node:net";
import { PassThrough } from "node:stream";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readBody } from "../src/http/body.ts";
import { snapshotBlob, snapshotPath } from "./helpers/snapshot.ts";
import { signRequest } from "./helpers/signer.ts";
import { createGroup, startTestRelay } from "./helpers/test-relay.ts";

setFlagsFromString("--expose-gc");
const collect = runInNewContext("gc") as () => void;

const CHUNK_BYTES = 65_536;

/** What readBody uses of a request: a stream with headers that is not yet complete. No length: chunked. */
const chunkedRequest = () => Object.assign(new PassThrough(), { headers: {}, complete: false });

type Request = ReturnType<typeof chunkedRequest>;

/** Sends `count` chunks and keeps only weak references to them. */
function sendChunks(req: Request, count: number): WeakRef<Buffer>[] {
  return Array.from({ length: count }, () => {
    const chunk = Buffer.alloc(CHUNK_BYTES, 1);
    req.write(chunk);
    return new WeakRef(chunk);
  });
}

async function stillHeld(refs: readonly WeakRef<Buffer>[]): Promise<number> {
  // A WeakRef keeps its target until the job that made it has ended.
  await new Promise((resolve) => setImmediate(resolve));
  collect();
  return refs.filter((ref) => ref.deref() !== undefined).length;
}

describe("a body that ends early", () => {
  it.each<readonly [string, number, string, (req: Request) => void]>([
    ["goes over the cap", 2 * CHUNK_BYTES, "payload-too-large", (req) => void sendChunks(req, 1)],
    // A timed-out request reaches readBody as one of these two: its socket is destroyed.
    ["is reset by the client", 8 * CHUNK_BYTES, "invalid-request", (req) => void req.destroy(new Error("ECONNRESET"))],
    ["is closed before it is complete", 8 * CHUNK_BYTES, "invalid-request", (req) => void req.destroy()],
  ])("frees what was buffered when it %s", async (_name, cap, code, end) => {
    const req = chunkedRequest();
    const body = readBody(req as unknown as IncomingMessage, cap);
    const refused = expect(body).rejects.toMatchObject({ code });
    const refs = sendChunks(req, 2);
    expect(await stillHeld(refs)).toBe(2); // the check can see a held chunk
    end(req);
    await refused;
    for (const event of ["data", "end", "close"]) expect(req.listenerCount(event), event).toBe(0);
    expect(await stillHeld(refs)).toBe(0);
  });
});

describe("a body that arrives whole", () => {
  it("lets go of its chunks once they are joined", async () => {
    const req = chunkedRequest();
    const body = readBody(req as unknown as IncomingMessage, 8 * CHUNK_BYTES);
    const refs = sendChunks(req, 2);
    req.complete = true;
    req.end();
    expect((await body).length).toBe(2 * CHUNK_BYTES);
    expect(req.listenerCount("end")).toBeGreaterThan(0); // the request still reaches readBody's state
    expect(await stillHeld(refs)).toBe(0);
  });
});

describe("a chunked upload over the cap", () => {
  afterEach(() => void vi.restoreAllMocks());

  it("is not put together when it ends after the 413", async () => {
    const relay = await startTestRelay({ maxSnapshotBytes: 2_000 });
    const group = await createGroup(relay);
    const path = snapshotPath(group, 1);
    const signed = signRequest(group.device, { method: "PUT", path, body: snapshotBlob({ group, n: 1 }), timestamp: relay.now() });
    const lines = Object.entries(signed).map(([name, value]) => `${name}: ${value}\r\n`);
    const chunk = (size: number): string => `${size.toString(16)}\r\n${"x".repeat(size)}\r\n`;
    const socket = connect(relay.relay.port, "127.0.0.1");
    const answer = new Promise<string>((done) => socket.once("data", (data: Buffer) => done(data.toString())));
    const closed = new Promise((done) => socket.once("close", done));
    socket.on("error", () => undefined);
    socket.write(`PUT ${path} HTTP/1.1\r\n${lines.join("")}transfer-encoding: chunked\r\n\r\n${chunk(1_500)}${chunk(600)}`);
    expect(await answer).toMatch(/^HTTP\/1\.1 413 /);
    const concat = vi.spyOn(Buffer, "concat");
    socket.write("0\r\n\r\n"); // the body ends while the refused request lingers
    await closed;
    const buffered = concat.mock.calls.flatMap(([list]) => [...list]).filter((part) => part[0] === "x".charCodeAt(0));
    expect(buffered).toEqual([]);
  });
});
