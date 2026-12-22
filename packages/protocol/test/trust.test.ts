import { describe, expect, it } from "vitest";
import { compareOrderKey, isAuthorizedRequestSigner, replayTrust, type TrustHeader } from "../src/trust.ts";
import { asTrustHeaders, goldenTrust } from "./golden.ts";

describe("replayTrust against golden/trust.json", () => {
  it.each(goldenTrust())("$name", ({ root, headers, expected }) => {
    expect(replayTrust(root, asTrustHeaders(headers))).toEqual(expected);
  });

  it("has the sequences the design requires", () => {
    expect(goldenTrust().map((v) => v.name)).toEqual([
      "first-device",
      "pairing-add",
      "remove",
      "add-signed-by-removed-device-is-ignored",
      "recovery-add-after-all-devices-removed",
      "old-recovery-key-ignored-after-rotate",
      "key-epoch-needs-a-trusted-device",
      "device-reset",
      "same-hlc-tie-break-by-device-id",
    ]);
  });
});

describe("replayTrust rules", () => {
  it("starts with only the root as a known signer", () => {
    expect(replayTrust({ recoveryKey: "R" }, [])).toEqual({ recoveryKey: "R", knownSigners: ["R"], trusted: [], ignored: [] });
  });

  it("does not mutate its input", () => {
    const headers = Object.freeze(asTrustHeaders(goldenTrust()[3]?.headers ?? []));
    expect(() => replayTrust({ recoveryKey: goldenTrust()[3]?.root.recoveryKey ?? "" }, headers)).not.toThrow();
  });

  it("skips headers that carry no trust type", () => {
    const plain = { opId: "o1", hlc: "h1", deviceId: "A" } as TrustHeader;
    expect(replayTrust({ recoveryKey: "R" }, [plain]).ignored).toEqual([]);
  });
});

describe("compareOrderKey", () => {
  const key = (hlc: string, deviceId: string, opId: string) => ({ hlc, deviceId, opId });
  it("orders by hlc, then deviceId, then opId, comparing UTF-16 code units", () => {
    expect(compareOrderKey(key("a", "z", "z"), key("b", "a", "a"))).toBeLessThan(0);
    expect(compareOrderKey(key("a", "a", "z"), key("a", "b", "a"))).toBeLessThan(0);
    expect(compareOrderKey(key("a", "a", "a"), key("a", "a", "b"))).toBeLessThan(0);
    expect(compareOrderKey(key("a", "a", "a"), key("a", "a", "a"))).toBe(0);
    expect(compareOrderKey(key("a", "B", "a"), key("a", "a", "a"))).toBeLessThan(0);
  });
});

describe("isAuthorizedRequestSigner", () => {
  const state = { recoveryKey: "R", knownSigners: ["A", "R"], trusted: ["A"], ignored: [] };
  it("accepts a trusted device and the current recovery key only", () => {
    expect(isAuthorizedRequestSigner(state, "A")).toBe(true);
    expect(isAuthorizedRequestSigner(state, "R")).toBe(true);
    expect(isAuthorizedRequestSigner(state, "B")).toBe(false);
  });
});
