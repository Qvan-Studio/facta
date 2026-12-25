import { request as httpRequest } from "node:http";
import { ErrorResponseSchema } from "@qvan-studio/facta-protocol";
import { goldenSeed, loadGolden, type GoldenKeyName } from "@qvan-studio/facta-protocol/testing";
import { describe, expect, it } from "vitest";
import { authenticate } from "../src/http/auth.ts";
import { createRateLimiter } from "../src/http/rate-limit.ts";
import { openRelayDatabase } from "../src/storage/schema.ts";
import { groupId, keyFromSeed, opId, signRequest, testKey } from "./helpers/signer.ts";
import { createGroup, errorCode, startTestRelay, tempDir, type Reply, type TestRelay } from "./helpers/test-relay.ts";

interface GoldenRequest {
  name: string;
  signer: GoldenKeyName;
  method: string;
  path: string;
  bodyHex: string;
  timestamp: number;
  nonce: string;
  signature: string;
}
const golden = loadGolden("requests") as GoldenRequest[];
const queryBody = Buffer.from('{"since":{}}');

async function setup() {
  const relay = await startTestRelay();
  const group = await createGroup(relay);
  const path = `${group.path}/headers/query`;
  const signed = (overrides: { timestamp?: number; nonce?: string; key?: ReturnType<typeof testKey>; path?: string } = {}) =>
    signRequest(overrides.key ?? group.device, {
      method: "POST",
      path: overrides.path ?? path,
      body: queryBody,
      timestamp: overrides.timestamp ?? relay.now(),
      ...(overrides.nonce === undefined ? {} : { nonce: overrides.nonce }),
    });
  const post = (headers: Record<string, string>, at = path): Promise<Reply> =>
    relay.raw({ method: "POST", path: at, headers, body: queryBody });
  return { relay, group, path, signed, post };
}

describe("request auth", () => {
  it("accepts a correctly signed request", async () => {
    const { post, signed } = await setup();
    expect((await post(signed())).status).toBe(200);
  });

  it("answers every authentication failure with the same 401 body", async () => {
    const { relay, group, path, signed, post } = await setup();
    const unknown = `/v1/groups/${groupId(99)}/headers/query`;
    const reused = signed();
    expect((await post(reused)).status).toBe(200);
    const tampered = { ...signed(), "facta-signature": signed()["facta-signature"] ?? "" };
    const replies = [
      await post({}), // unsigned
      await post(tampered), // signature of another nonce
      await post(signed({ timestamp: relay.now() - 300_001 })),
      await post(signed({ timestamp: relay.now() + 300_001 })),
      await post(reused), // reused nonce
      await post(signed({ key: testKey("deviceB") })), // the stolen group id
      await post(signed({ path: unknown }), unknown), // unknown group
      await relay.raw({ method: "GET", path: `${group.path}/bodies/${opId(1)}/content` }),
    ];
    expect(replies.map((r) => r.status)).toEqual(replies.map(() => 401));
    const bodies = new Set(replies.map((r) => r.bytes.toString()));
    expect(bodies.size).toBe(1);
    expect(ErrorResponseSchema.parse(replies[0]?.json()).error.code).toBe("unauthenticated");
    expect(path).toContain(group.id);
  });

  it("accepts a timestamp exactly 300,000 ms away", async () => {
    const { relay, signed, post } = await setup();
    expect((await post(signed({ timestamp: relay.now() - 300_000 }))).status).toBe(200);
    expect((await post(signed({ timestamp: relay.now() + 300_000 }))).status).toBe(200);
  });

  it("keeps a nonce used for as long as its timestamp is acceptable", async () => {
    const { relay, signed, post } = await setup();
    const headers = signed({ timestamp: relay.now() + 300_000 });
    expect((await post(headers)).status).toBe(200);
    relay.advance(600_000);
    expect((await post(headers)).status).toBe(401);
  });

  it("remembers nonces across a restart", async () => {
    const { relay, signed, post } = await setup();
    const headers = signed();
    expect((await post(headers)).status).toBe(200);
    await relay.relay.close();
    const again = await startTestRelay({}, relay.dataDir);
    const reply = await again.raw({
      method: "POST",
      path: `/v1/groups/${groupId(7)}/headers/query`,
      headers,
      body: queryBody,
    });
    expect(reply.status).toBe(401);
  });

  it("does not record the nonce of a request whose signature fails", async () => {
    const { signed, post } = await setup();
    const good = signed({ nonce: "RERERERERERERERERERERA" });
    const bad = { ...good, "facta-signature": signed()["facta-signature"] ?? "" };
    expect((await post(bad)).status).toBe(401);
    expect((await post(good)).status).toBe(200);
  });

  it.each(["?x=1", "?"])("rejects a query string (%s) with 400", async (suffix) => {
    const { path, signed, post } = await setup();
    const reply = await post(signed(), `${path}${suffix}`);
    expect(reply.status).toBe(400);
    expect(errorCode(reply)).toBe("invalid-request");
  });

  it("verifies the signature over the path exactly as sent, never a decoded form", async () => {
    const { relay, group } = await setup();
    const literal = `${group.path}/bodies/${opId(1).replace("-", "%2D")}/content`;
    const decoded = decodeURIComponent(literal);
    const get = (signedPath: string) =>
      relay.raw({
        method: "GET",
        path: literal,
        headers: signRequest(group.device, { method: "GET", path: signedPath, body: new Uint8Array(), timestamp: relay.now() }),
      });
    // Signed as sent: authentication passes, and the encoded id is then refused as malformed.
    expect((await get(literal)).status).toBe(400);
    // Signed over the decoded form of the same path: the signature does not match.
    expect((await get(decoded)).status).toBe(401);
  });

  it("does not normalise dot segments before matching or verifying", async () => {
    const { relay, group } = await setup();
    const path = `${group.path}/bodies/../headers/query`;
    const reply = await relay.send(group.device, "POST", path, { since: {} });
    expect(reply.status).toBe(404);
  });

  it("authenticates every golden request vector as its signer, at the vector's time", async () => {
    const db = openRelayDatabase(await tempDir(), () => 0);
    try {
      for (const vector of golden) {
        const key = keyFromSeed(goldenSeed(vector.signer));
        const headers = {
          "facta-device": key.publicKey,
          "facta-timestamp": String(vector.timestamp),
          "facta-nonce": vector.nonce,
          "facta-signature": vector.signature,
        };
        const body = Buffer.from(vector.bodyHex, "hex");
        const request = { method: vector.method, path: vector.path, headers, body, params: {} };
        const deps = { db, now: () => vector.timestamp, maxGroupBytes: 1 };
        const options = { group: false, signer: "any" as const, maxBody: body.length };
        const result = authenticate(deps, createRateLimiter(600, deps.now), request, options);
        expect(result, vector.name).toEqual({ signer: key.publicKey });
      }
    } finally {
      db.close();
    }
  });
});

describe("responses and limits", () => {
  const expectBaseHeaders = (reply: Reply): void => {
    expect(reply.headers["facta-protocol"]).toBe("1");
    expect(reply.headers["cache-control"]).toBe("no-store");
    expect(reply.headers["x-content-type-options"]).toBe("nosniff");
    expect(Object.keys(reply.headers).filter((name) => name.startsWith("access-control-"))).toEqual([]);
  };

  it("sends the base headers and no CORS header on success and every kind of failure", async () => {
    const { relay, group, signed, post } = await setup();
    const replies = [
      await post(signed()),
      await post({}),
      await relay.raw({ method: "OPTIONS", path: `${group.path}/headers`, headers: { origin: "https://example.test" } }),
      await relay.raw({ method: "GET", path: "/nope" }),
      await relay.raw({ method: "POST", path: "/v1/groups", headers: { expect: "something-else" } }),
    ];
    replies.forEach(expectBaseHeaders);
    for (const reply of replies.slice(1)) expect(ErrorResponseSchema.safeParse(reply.json()).success).toBe(true);
  });

  it("answers a request node:http cannot parse with the same headers and error shape", async () => {
    const { relay } = await setup();
    const text = await new Promise<string>((resolve, reject) => {
      void import("node:net").then(({ connect }) => {
        const socket = connect(relay.relay.port, "127.0.0.1", () => socket.write("NOT A REQUEST\r\n\r\n"));
        let data = "";
        socket.on("data", (chunk: Buffer) => (data += chunk.toString()));
        socket.on("error", reject);
        socket.on("end", () => resolve(data));
      });
    });
    expect(text).toMatch(/^HTTP\/1\.1 400 /);
    expect(text).toContain("facta-protocol: 1\r\n");
    expect(text).toContain("cache-control: no-store\r\n");
    expect(text).toContain("x-content-type-options: nosniff\r\n");
    expect(ErrorResponseSchema.safeParse(JSON.parse(text.slice(text.indexOf("\r\n\r\n") + 4))).success).toBe(true);
  });

  /** Sends only the headers and a first piece: the answer must not wait for the rest. */
  const startUpload = (relay: TestRelay, path: string, headers: Record<string, string | number>, piece: Buffer, method = "PUT") =>
    new Promise<number>((resolve, reject) => {
      const req = httpRequest({ host: "127.0.0.1", port: relay.relay.port, method, path, headers, agent: false });
      req.on("response", (res) => {
        resolve(res.statusCode ?? 0);
        req.destroy();
      });
      req.on("error", reject);
      req.write(piece);
    });

  it("answers 413 from the declared length or the bytes read, without reading further", async () => {
    const relay = await startTestRelay({ maxBodyBytes: 1024 });
    const path = `/v1/groups/${groupId(1)}/bodies/${opId(1)}/content`;
    expect(await startUpload(relay, path, { "content-length": 1025 }, Buffer.alloc(1))).toBe(413);
    expect(await startUpload(relay, path, { "transfer-encoding": "chunked" }, Buffer.alloc(2048))).toBe(413);
  });

  it("caps header pushes at 1 MiB and other JSON routes at 64 KiB", async () => {
    const relay = await startTestRelay();
    const pushPath = `/v1/groups/${groupId(1)}/headers`;
    // At the cap the body is read and authentication answers; one byte over, the length alone does.
    const whole = await relay.raw({ method: "POST", path: pushPath, body: Buffer.alloc(1_048_576, 32) });
    expect(whole.status).toBe(401);
    const declared = (path: string, size: number) =>
      startUpload(relay, path, { "content-length": size }, Buffer.alloc(1), "POST");
    expect(await declared(pushPath, 1_048_577)).toBe(413);
    expect(await declared(`/v1/groups/${groupId(1)}/headers/query`, 65_537)).toBe(413);
    expect(await declared("/v1/groups", 65_537)).toBe(413);
  });

  it("logs the route pattern and status, never the path, signature or nonce", async () => {
    const { relay, group, signed, post } = await setup();
    const headers = signed();
    await post(headers);
    const text = relay.logs.join("\n");
    expect(text).toContain('"route":"/v1/groups/:g/headers/query"');
    expect(text).toContain('"status":200');
    const bodyForms = [queryBody.toString(), queryBody.toString("base64"), queryBody.toString("hex")];
    for (const secret of [group.id, headers["facta-signature"], headers["facta-nonce"], ...bodyForms]) {
      expect(text).not.toContain(secret);
    }
  });
});
