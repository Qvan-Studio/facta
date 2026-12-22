import { describe, expect, it } from "vitest";
import { clientProof, newNonce, proofsMatch, serverProof } from "../../src/ipc/auth.ts";

const TOKEN = "t".repeat(43);

describe("handshake proofs", () => {
  it("generates 43-character base64url nonces that differ", () => {
    const a = newNonce();
    expect(a).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(newNonce()).not.toBe(a);
  });

  it("verifies a proof built from the same token and nonces", () => {
    const [cn, sn] = [newNonce(), newNonce()];
    expect(proofsMatch(serverProof(TOKEN, cn, sn), serverProof(TOKEN, cn, sn))).toBe(true);
    expect(proofsMatch(clientProof(TOKEN, cn, sn), clientProof(TOKEN, cn, sn))).toBe(true);
  });

  it("fails for a wrong token", () => {
    const [cn, sn] = [newNonce(), newNonce()];
    expect(proofsMatch(serverProof(TOKEN, cn, sn), serverProof("u".repeat(43), cn, sn))).toBe(false);
    expect(proofsMatch(clientProof(TOKEN, cn, sn), clientProof("u".repeat(43), cn, sn))).toBe(false);
  });

  it("fails when the nonces are swapped", () => {
    const [cn, sn] = [newNonce(), newNonce()];
    expect(proofsMatch(serverProof(TOKEN, cn, sn), serverProof(TOKEN, sn, cn))).toBe(false);
    expect(proofsMatch(clientProof(TOKEN, cn, sn), clientProof(TOKEN, sn, cn))).toBe(false);
  });

  it("keeps the server and client proofs apart (no reflection)", () => {
    const [cn, sn] = [newNonce(), newNonce()];
    expect(proofsMatch(serverProof(TOKEN, cn, sn), clientProof(TOKEN, sn, cn))).toBe(false);
    expect(proofsMatch(serverProof(TOKEN, cn, sn), clientProof(TOKEN, cn, sn))).toBe(false);
  });

  it("produces 43-character base64url proofs (HMAC-SHA256)", () => {
    expect(serverProof(TOKEN, "a", "b")).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  it("rejects a malformed or differently sized proof without throwing", () => {
    const expected = serverProof(TOKEN, "a", "b");
    expect(proofsMatch(expected, "")).toBe(false);
    expect(proofsMatch(expected, "short")).toBe(false);
    expect(proofsMatch(expected, `${expected}x`)).toBe(false);
    expect(proofsMatch(expected, "!".repeat(43))).toBe(false);
  });
});
