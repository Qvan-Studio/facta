import { describe, expect, it } from "vitest";
import { createHttpTransport, type HttpTransportOptions } from "../../../src/adapters/transport-http/transport-http.ts";
import { TransportError } from "../../../src/core/ports/index.ts";
import { makeWorld } from "../../contract/transport-world.ts";

const NOW = Date.UTC(2026, 0, 1);
const OP = "0194f7c2-0000-7000-8000-000000000001";
const world = makeWorld();

function transportWith(fetchImpl: typeof fetch, extra: Partial<HttpTransportOptions> = {}) {
  return createHttpTransport({
    baseUrl: "https://relay.example.com",
    syncGroupId: world.syncGroupId,
    deviceId: world.device.publicKey,
    sign: world.device.sign,
    nowMs: () => NOW,
    nonce: () => "AAAAAAAAAAAAAAAAAAAAAA",
    fetch: fetchImpl,
    ...extra,
  });
}

const replying = (status: number, body: unknown = {}, headers: Record<string, string> = {}): typeof fetch =>
  async () => new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers });

const errorBody = (code: string, extra: object = {}) => ({ error: { code, message: "made up text", ...extra } });

async function failure(promise: Promise<unknown>): Promise<TransportError> {
  const error = await promise.then(
    () => new Error("did not throw"),
    (e: unknown) => e,
  );
  if (!(error instanceof TransportError)) throw error;
  return error;
}

describe("HTTP status mapping", () => {
  it.each([
    [401, "unauthenticated", "unauthorized"],
    [403, "forbidden", "forbidden"],
    [404, "not-found", "not-found"],
    [409, "conflict", "conflict"],
    [409, "out-of-order", "out-of-order"],
    [409, "hash-mismatch", "hash-mismatch"],
    [413, "payload-too-large", "payload-too-large"],
    [429, "rate-limited", "rate-limited"],
    [429, "quota-exceeded", "over-quota"],
    [500, "internal", "server"],
    [503, "internal", "server"],
    [400, "invalid-request", "bad-response"],
  ])("maps %d %s", async (status, code, kind) => {
    const error = await failure(transportWith(replying(status, errorBody(code))).pullHeaders({}, 10));
    expect([error.kind, error.status]).toEqual([kind, status]);
    expect(error.message).not.toContain("made up text");
  });

  it("maps by status when the body is not a protocol error", async () => {
    expect((await failure(transportWith(replying(502, "<html>")).pullHeaders({}, 10))).kind).toBe("server");
    expect((await failure(transportWith(replying(429, "slow down")).pullHeaders({}, 10))).kind).toBe("rate-limited");
  });

  it("carries Retry-After and the op the relay named", async () => {
    const limited = transportWith(replying(429, errorBody("rate-limited"), { "retry-after": "7" }));
    expect((await failure(limited.pullHeaders({}, 10))).retryAfterMs).toBe(7000);
    const conflict = transportWith(replying(409, errorBody("conflict", { opId: OP })));
    expect((await failure(conflict.pushHeaders([]))).opId).toBe(OP);
  });

  it("maps getBody 404 to `missing` and 410 to `gone`; putBody 410 throws `gone`", async () => {
    for (const code of ["not-found", "not-uploaded"]) {
      expect(await transportWith(replying(404, errorBody(code))).getBody(OP, "content")).toEqual({ kind: "missing" });
    }
    const gone = transportWith(replying(410, errorBody("gone")));
    expect(await gone.getBody(OP, "content")).toEqual({ kind: "gone" });
    expect((await failure(gone.putBody(OP, "content", new Uint8Array(1)))).kind).toBe("gone");
  });

  it("maps createGroup 409 to `exists`", async () => {
    const transport = transportWith(replying(409, errorBody("conflict")));
    expect(await transport.createGroup(world.request)).toBe("exists");
  });

  it("says the local clock is off when a 401 comes with a far Date header", async () => {
    const reply = replying(401, errorBody("unauthenticated"), { date: new Date(NOW + 3_600_000).toUTCString() });
    expect((await failure(transportWith(reply).pullHeaders({}, 10))).message).toContain("clock");
    expect((await failure(transportWith(reply).pullHeaders({}, 10))).clockOff).toBe(true);
    const near = replying(401, errorBody("unauthenticated"), { date: new Date(NOW).toUTCString() });
    expect((await failure(transportWith(near).pullHeaders({}, 10))).clockOff).toBeUndefined();
    expect((await failure(transportWith(near).pullHeaders({}, 10))).message).not.toContain("clock");
  });

  it("maps a rejected fetch and a timeout to `offline`", async () => {
    const down = transportWith(async () => {
      throw new TypeError("fetch failed");
    });
    expect((await failure(down.pullHeaders({}, 10))).kind).toBe("offline");
    const hangs: typeof fetch = (_url, init) =>
      new Promise((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal?.reason)));
    expect((await failure(transportWith(hangs, { timeoutMs: 20 }).pullHeaders({}, 10))).kind).toBe("offline");
  });

  it("refuses a success answer that does not match the schema, or is not JSON, or is too large", async () => {
    for (const body of [{ headers: [{}], more: false }, "not json", "x".repeat(9 * 1024 * 1024)]) {
      expect((await failure(transportWith(replying(200, body)).pullHeaders({}, 10))).kind).toBe("bad-response");
    }
    const huge = replying(200, "x".repeat(3 * 1024 * 1024));
    expect((await failure(transportWith(huge).getBody(OP, "content"))).kind).toBe("bad-response");
  });

  it("signs every request, follows no redirect and keeps the signed path literal", async () => {
    const seen: { url: string; init: RequestInit }[] = [];
    const spy: typeof fetch = async (url, init) => {
      seen.push({ url: String(url), init: init ?? {} });
      return new Response(JSON.stringify({ headers: [], more: false }), { status: 200 });
    };
    await transportWith(spy).pullHeaders({}, 10);
    expect(seen[0]?.url).toBe(`https://relay.example.com/v1/groups/${world.syncGroupId}/headers/query`);
    expect(seen[0]?.init.redirect).toBe("error");
    const headers = seen[0]?.init.headers as Record<string, string>;
    expect(Object.keys(headers)).toEqual(
      expect.arrayContaining(["facta-device", "facta-timestamp", "facta-nonce", "facta-signature"]),
    );
  });
});

describe("the relay URL", () => {
  const never: typeof fetch = async () => new Response();

  it.each(["https://relay.example.com", "http://127.0.0.1:8710", "http://[::1]:8710", "http://localhost:8710/"])(
    "accepts %s",
    (baseUrl) => expect(() => transportWith(never, { baseUrl })).not.toThrow(),
  );

  it.each([
    "http://relay.example.com",
    "http://127.0.0.1.example.com",
    "http://localhost.example.com",
    "ftp://relay.example.com",
    "https://user:pw@relay.example.com",
    "https://relay.example.com/sub",
    "https://relay.example.com/?q=1",
    "not a url",
  ])("refuses %s", (baseUrl) => expect(() => transportWith(never, { baseUrl })).toThrow(/relay URL/));
});

describe("HTTP snapshot listing", () => {
  const id = (n: number) => `0194f7c2-0000-7000-8000-00000000000${n}`;
  const manifest = {
    v: 1,
    snapshotId: id(1),
    syncGroupId: world.syncGroupId,
    producerDeviceId: world.device.publicKey,
    createdHlc: "00mb0lr40-0000",
    frontier: {},
    headerCount: 1,
    merkleRoot: "A".repeat(43),
    heads: { sha256: "A".repeat(43), size: 5 },
  };
  const listing = (n: number, m: object) => ({ id: id(n), manifest: m, signature: "A".repeat(86), size: 10 });

  it("leaves out an entry whose manifest is not a snapshot manifest, and keeps the other", async () => {
    const snapshots = [listing(2, { v: 1 }), listing(1, manifest)];
    const listed = await transportWith(replying(200, { snapshots })).latestSnapshots();
    expect(listed.map((s) => s.id)).toEqual([id(1)]);
  });
});
