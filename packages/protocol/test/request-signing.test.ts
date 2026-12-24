import { describe, expect, it } from "vitest";
import {
  AUTH_HEADERS,
  authHeaders,
  bodySha256,
  readAuthHeaders,
  REQUEST_WINDOW_MS,
  requestSigningInput,
  verifyRequestSignature,
} from "../src/request-signing.ts";
import { b64uEncode, fromHex, toHex } from "../src/encoding.ts";
import { goldenKeys, goldenRequests, type GoldenRequest } from "./golden.ts";

const fieldsOf = (r: GoldenRequest) => ({
  method: r.method,
  path: r.path,
  bodySha256: r.bodySha256,
  timestamp: r.timestamp,
  nonce: r.nonce,
});

const headersOf = (r: GoldenRequest, overrides: Record<string, string | undefined> = {}) => ({
  ...authHeaders({ ...fieldsOf(r), signer: goldenKeys()[r.signer]?.publicKey ?? "", signature: r.signature }),
  ...overrides,
});

const verify = (r: GoldenRequest, extra: Partial<Parameters<typeof verifyRequestSignature>[0]> = {}) =>
  verifyRequestSignature({
    method: r.method,
    path: r.path,
    body: fromHex(r.bodyHex),
    headers: headersOf(r),
    nowMs: r.timestamp,
    ...extra,
  });

describe("request signing", () => {
  it("uses the decided header names and window", () => {
    expect(AUTH_HEADERS).toEqual({
      device: "facta-device",
      timestamp: "facta-timestamp",
      nonce: "facta-nonce",
      signature: "facta-signature",
    });
    expect(REQUEST_WINDOW_MS).toBe(300_000);
  });

  it.each(goldenRequests())("matches the golden vector $name", (r) => {
    expect(bodySha256(fromHex(r.bodyHex))).toBe(r.bodySha256);
    expect(toHex(requestSigningInput(fieldsOf(r)))).toBe(r.signingInputHex);
    expect(verify(r)).toEqual({
      ok: true,
      signer: goldenKeys()[r.signer]?.publicKey,
      nonce: r.nonce,
      timestamp: r.timestamp,
    });
  });

  it("hashes the empty body as the SHA-256 of zero bytes", () => {
    expect(bodySha256(new Uint8Array(0))).toBe("47DEQpj8HBSa-_TImW-5JCeuQeRkm5NMpJWZG3hSuFU");
  });

  it("builds the four auth headers", () => {
    const r = goldenRequests()[0] as GoldenRequest;
    expect(Object.keys(headersOf(r)).sort()).toEqual(Object.values(AUTH_HEADERS).sort());
    expect(headersOf(r)[AUTH_HEADERS.timestamp]).toBe(String(r.timestamp));
  });
});

describe("verifyRequestSignature verdicts", () => {
  const r = goldenRequests()[1] as GoldenRequest;

  it("accepts a timestamp exactly 5 minutes away, in both directions", () => {
    expect(verify(r, { nowMs: r.timestamp + REQUEST_WINDOW_MS }).ok).toBe(true);
    expect(verify(r, { nowMs: r.timestamp - REQUEST_WINDOW_MS }).ok).toBe(true);
  });

  it("rejects a timestamp 5 minutes + 1 ms away with stale-timestamp", () => {
    expect(verify(r, { nowMs: r.timestamp + REQUEST_WINDOW_MS + 1 })).toEqual({ ok: false, reason: "stale-timestamp" });
    expect(verify(r, { nowMs: r.timestamp - REQUEST_WINDOW_MS - 1 })).toEqual({ ok: false, reason: "stale-timestamp" });
  });

  it("reports missing-auth when any auth header is absent", () => {
    for (const name of Object.values(AUTH_HEADERS)) {
      expect(verify(r, { headers: headersOf(r, { [name]: undefined }) }), name).toEqual({ ok: false, reason: "missing-auth" });
    }
  });

  it("reports malformed-auth for bad header values", () => {
    const bad: Record<string, string> = {
      [AUTH_HEADERS.device]: "short",
      [AUTH_HEADERS.nonce]: `${r.nonce}A`,
      [AUTH_HEADERS.signature]: "x".repeat(86) + "=",
      [AUTH_HEADERS.timestamp]: "12.5",
    };
    for (const [name, value] of Object.entries(bad)) {
      expect(verify(r, { headers: headersOf(r, { [name]: value }) }), name).toEqual({ ok: false, reason: "malformed-auth" });
    }
    expect(verify(r, { headers: { ...headersOf(r), [AUTH_HEADERS.nonce]: [r.nonce, r.nonce] } as never })).toEqual({
      ok: false,
      reason: "malformed-auth",
    });
  });

  it("reports malformed-auth for a path that is not a /v1/ path without a query", () => {
    for (const path of ["/other/x", "/v1/x?y=1", "v1/x"]) {
      expect(verify(r, { path }), path).toEqual({ ok: false, reason: "malformed-auth" });
    }
  });

  it("reports bad-signature when the body, path, method or signer changes", () => {
    const flipped = Uint8Array.from(fromHex(r.bodyHex), (b, i) => (i === 0 ? b ^ 1 : b));
    expect(verify(r, { body: flipped })).toEqual({ ok: false, reason: "bad-signature" });
    expect(verify(r, { path: `${r.path}x` })).toEqual({ ok: false, reason: "bad-signature" });
    expect(verify(r, { method: "PUT" })).toEqual({ ok: false, reason: "bad-signature" });
    const other = goldenKeys()["deviceC"]?.publicKey ?? "";
    expect(verify(r, { headers: headersOf(r, { [AUTH_HEADERS.device]: other }) })).toEqual({ ok: false, reason: "bad-signature" });
    expect(verify(r, { headers: headersOf(r, { [AUTH_HEADERS.nonce]: b64uEncode(new Uint8Array(16)) }) })).toEqual({
      ok: false,
      reason: "bad-signature",
    });
  });

  it("checks staleness before the signature", () => {
    expect(verify(r, { nowMs: r.timestamp + 10 * REQUEST_WINDOW_MS, body: new Uint8Array([1]) })).toEqual({
      ok: false,
      reason: "stale-timestamp",
    });
  });
});

describe("readAuthHeaders, what is known before the body", () => {
  const r = goldenRequests()[1] as GoldenRequest;
  const read = (extra: Partial<Parameters<typeof readAuthHeaders>[0]> = {}) =>
    readAuthHeaders({ method: r.method, path: r.path, headers: headersOf(r), nowMs: r.timestamp, ...extra });

  it("returns the four values without checking the signature", () => {
    const forged = b64uEncode(new Uint8Array(64));
    expect(read({ headers: headersOf(r, { [AUTH_HEADERS.signature]: forged }) })).toEqual({
      ok: true,
      signer: goldenKeys()[r.signer]?.publicKey,
      nonce: r.nonce,
      timestamp: r.timestamp,
      signature: forged,
    });
  });

  it("gives the same reasons as verifyRequestSignature", () => {
    expect(read({ headers: {} })).toEqual({ ok: false, reason: "missing-auth" });
    expect(read({ headers: headersOf(r, { [AUTH_HEADERS.nonce]: "short" }) })).toEqual({ ok: false, reason: "malformed-auth" });
    expect(read({ nowMs: r.timestamp + REQUEST_WINDOW_MS + 1 })).toEqual({ ok: false, reason: "stale-timestamp" });
  });
});
