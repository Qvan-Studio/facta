import { createHash, randomBytes } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createLaunchCodes, LAUNCH_CODE_TTL_MS, MAX_OUTSTANDING_CODES } from "../../src/viewer/launch-codes.ts";

const sha256 = (bytes: Uint8Array): Uint8Array => createHash("sha256").update(bytes).digest();
const make = () => createLaunchCodes(randomBytes, sha256);
const NOW = 1_000_000;

afterEach(() => vi.restoreAllMocks());

describe("launch codes", () => {
  it("issues 32 random bytes as 43 base64url characters that expire in 60 s", () => {
    const issued = createLaunchCodes((n) => new Uint8Array(n).fill(0xff), sha256).issue(NOW);
    expect(issued.code).toBe(Buffer.alloc(32, 0xff).toString("base64url"));
    expect(issued.code).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(issued.expiresAt).toBe(NOW + 60_000);
    expect(LAUNCH_CODE_TTL_MS).toBe(60_000);
  });

  it("accepts a code once", () => {
    const codes = make();
    const { code } = codes.issue(NOW);
    expect(codes.redeem(code, NOW)).toBe(true);
    expect(codes.redeem(code, NOW)).toBe(false);
  });

  it("rejects an unknown code", () => {
    const codes = make();
    codes.issue(NOW);
    expect(codes.redeem("A".repeat(43), NOW)).toBe(false);
  });

  it.each([
    [59_999, true],
    [60_000, false],
  ])("redeemed after %i ms gives %s", (age, expected) => {
    const codes = make();
    const { code } = codes.issue(NOW);
    expect(codes.redeem(code, NOW + age)).toBe(expected);
  });

  it("evicts the oldest when a 17th code is issued", () => {
    const codes = make();
    const issued = Array.from({ length: MAX_OUTSTANDING_CODES + 1 }, () => codes.issue(NOW).code);
    expect(MAX_OUTSTANDING_CODES).toBe(16);
    expect(codes.redeem(issued[0] ?? "", NOW)).toBe(false);
    expect(issued.slice(1).map((code) => codes.redeem(code, NOW))).toEqual(Array(16).fill(true));
  });

  // The map is private, so this watches what is put into any Map while a code is issued.
  it("keeps only a hash of the code", () => {
    const set = vi.spyOn(Map.prototype, "set");
    const { code } = make().issue(NOW);
    const stored = set.mock.calls.map((call) => JSON.stringify(call));
    set.mockRestore();
    expect(stored.length).toBeGreaterThan(0);
    expect(stored.join("\n")).not.toContain(code);
    expect(stored.join("\n")).toContain(createHash("sha256").update(code).digest("base64url"));
  });
});
