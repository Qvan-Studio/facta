import { beforeEach, describe, expect, it } from "vitest";
import { newUuidV7 } from "../../../src/core/op/ids.ts";
import { memoryContentSchema, structureSchema } from "../../../src/core/op/schemas.ts";
import type { MemoryContent } from "../../../src/core/op/types.ts";
import {
  deviceAdd,
  deviceRemove,
  expire,
  forget,
  groupSetting,
  keyEpoch,
  pin,
  recoveryRotate,
  remember,
  resetOpBuilders,
  revise,
  testDeviceId,
  touch,
} from "../../support/ops.ts";

const ID = "017f22e2-79b0-7001-8203-040506070809";
const dev = testDeviceId("subject");
// Half of a surrogate pair: high alone, low alone, and a pair in the wrong order.
const LONE_SURROGATES = ["a\ud83d", "\ude00b", "\ude00\ud83d"];
const EMOJI = "ok \u{1f600}";

beforeEach(resetOpBuilders);

describe("structure rejections (one case per rule)", () => {
  const good = remember().structure;
  const bad = (structure: unknown) => structureSchema.safeParse(structure).success;

  it("accepts the baseline", () => expect(bad(good)).toBe(true));

  it("rejects an unknown key", () => expect(bad({ ...good, extra: 1 })).toBe(false));
  it("rejects a wrong type version", () => expect(bad({ ...good, type: "remember/v2" })).toBe(false));
  it("rejects a non-UUIDv7 id", () => {
    expect(bad(revise("017f22e2-79b0-4001-8203-040506070809").structure)).toBe(false);
    expect(bad(revise("017F22E2-79B0-7001-8203-040506070809").structure)).toBe(false);
  });
  it("rejects an empty Forget.versions", () => expect(bad(forget(ID, []).structure)).toBe(false));
  it("rejects duplicate Forget.versions", () => expect(bad(forget(ID, [ID, ID]).structure)).toBe(false));
  it("rejects more than 4096 Forget.versions", () => {
    const ids = Array.from({ length: 4097 }, (_, i) => newUuidV7(i, new Uint8Array(10)));
    expect(bad(forget(ID, ids.slice(0, 4096)).structure)).toBe(true);
    expect(bad(forget(ID, ids).structure)).toBe(false);
  });
  it("rejects a bad createdAt", () => {
    for (const createdAt of [-1, 1.5, 8.64e15 + 1, Number.NaN, Number.POSITIVE_INFINITY, "1"]) {
      expect(bad({ ...good, createdAt })).toBe(false);
    }
    expect(bad({ ...good, createdAt: 8.64e15 })).toBe(true);
    expect(bad({ ...good, createdAt: 0 })).toBe(true);
  });
  it("rejects a bad Expire cutoff", () => {
    expect(bad(expire(ID, -1).structure)).toBe(false);
    expect(bad(expire(ID, 0.5).structure)).toBe(false);
    expect(bad(expire(ID, 8.64e15 + 1).structure)).toBe(false);
  });
  it("rejects a bad source, touch kind, retention value and settings key", () => {
    expect(bad({ ...good, source: "robot" })).toBe(false);
    expect(bad({ ...touch(ID, "used").structure, kind: "seen" })).toBe(false);
    expect(bad({ ...groupSetting("trim").structure, value: "never" })).toBe(false);
    expect(bad({ ...groupSetting("trim").structure, key: "other" })).toBe(false);
  });
  it("rejects a non-boolean pin value", () => expect(bad({ ...pin(ID, true).structure, value: 1 })).toBe(false));
  it("rejects a bad DeviceId", () => {
    expect(bad(deviceRemove("short").structure)).toBe(false);
    expect(bad(deviceRemove(`${"A".repeat(42)}=`).structure)).toBe(false);
    expect(bad(deviceRemove("A".repeat(44)).structure)).toBe(false);
  });
  it("rejects a bad device name", () => {
    expect(bad(deviceAdd(dev, { name: "" }).structure)).toBe(false);
    expect(bad(deviceAdd(dev, { name: "n".repeat(65) }).structure)).toBe(false);
    expect(bad(deviceAdd(dev, { name: "n".repeat(64) }).structure)).toBe(true);
  });
  it("rejects lone surrogates in a device name", () => {
    for (const name of LONE_SURROGATES) expect(bad(deviceAdd(dev, { name }).structure)).toBe(false);
    expect(bad(deviceAdd(dev, { name: EMOJI }).structure)).toBe(true);
  });
  it("rejects an empty, non-base64url or padded kemPublicKey", () => {
    for (const kemPublicKey of ["", "a=", "a b", "a+b", "a/b"]) {
      expect(bad({ ...deviceAdd(dev).structure, kemPublicKey })).toBe(false);
      expect(bad({ ...recoveryRotate(dev).structure, kemPublicKey })).toBe(false);
    }
  });
  it("rejects bad wrappedKeys", () => {
    const epoch = keyEpoch([dev]).structure;
    expect(bad({ ...epoch, wrappedKeys: [] })).toBe(false);
    expect(bad(keyEpoch([dev, dev]).structure)).toBe(false);
    expect(bad({ ...epoch, wrappedKeys: [{ recipient: dev, wrapped: "" }] })).toBe(false);
    expect(bad({ ...epoch, wrappedKeys: [{ recipient: dev, wrapped: "x=" }] })).toBe(false);
    expect(bad({ ...epoch, wrappedKeys: [{ recipient: dev, wrapped: "x", extra: 1 }] })).toBe(false);
    const many = Array.from({ length: 65 }, (_, i) => testDeviceId(`d${i}`));
    expect(bad(keyEpoch(many.slice(0, 64)).structure)).toBe(true);
    expect(bad(keyEpoch(many).structure)).toBe(false);
    expect(bad({ ...epoch, epochId: "nope" })).toBe(false);
  });
});

describe("content rejections (one case per rule)", () => {
  const ok = (content: unknown) => memoryContentSchema.safeParse(content).success;
  const base = remember().content as MemoryContent;

  it("accepts the baseline", () => expect(ok(base)).toBe(true));
  it("rejects a malformed scope", () => {
    for (const scope of ["", "Global", "repo:acme", "repo:/widgets", "repo:acme/", "repo:a b/c", "repo:acme/widgets\n", "repo:a//b", "repo:a/b/", "repo:/a/b"]) {
      expect(ok({ ...base, scope })).toBe(false);
    }
    expect(ok({ ...base, scope: "global" })).toBe(true);
    expect(ok({ ...base, scope: `repo:${"a".repeat(100)}/${"b".repeat(100)}` })).toBe(true);
    expect(ok({ ...base, scope: `repo:${"a".repeat(101)}/b` })).toBe(false);
  });
  it("accepts nested repository scopes (GitLab subgroups, Azure DevOps) up to the caps", () => {
    expect(ok({ ...base, scope: "repo:acme/platform/widgets" })).toBe(true);
    const segments = (n: number) => Array.from({ length: n }, (_, i) => `g${i}`).join("/");
    expect(ok({ ...base, scope: `repo:${segments(20)}` })).toBe(true);
    expect(ok({ ...base, scope: `repo:${segments(21)}` })).toBe(false);
    // Total length: "repo:" plus at most 300 characters of path.
    const long = Array.from({ length: 3 }, () => "a".repeat(99)).join("/"); // 299 chars
    expect(ok({ ...base, scope: `repo:${long}/b` })).toBe(false); // 301
    expect(ok({ ...base, scope: `repo:${long.slice(1)}/b` })).toBe(true); // 300
  });
  it("rejects empty and over-long text", () => {
    expect(ok({ ...base, text: "" })).toBe(false);
    expect(ok({ ...base, text: "x".repeat(4097) })).toBe(false);
    expect(ok({ ...base, text: "x".repeat(4096) })).toBe(true);
  });
  it("rejects lone surrogates in every free-text field", () => {
    for (const value of LONE_SURROGATES) {
      expect(ok({ ...base, text: value })).toBe(false);
      expect(ok({ ...base, origin: { agent: value } })).toBe(false);
      expect(ok({ ...base, origin: { sessionId: value } })).toBe(false);
    }
    expect(ok({ ...base, text: EMOJI, origin: { agent: EMOJI, sessionId: EMOJI } })).toBe(true);
  });
  it("rejects a bad kind", () => expect(ok({ ...base, kind: "rumor" })).toBe(false));
  it("rejects a tag that does not match the pattern", () => {
    for (const tag of ["", "-a", "A", "a_b", "a b", "a".repeat(49)]) expect(ok({ ...base, tags: [tag] })).toBe(false);
    expect(ok({ ...base, tags: ["a".repeat(48)] })).toBe(true);
  });
  it("rejects unsorted tags", () => expect(ok({ ...base, tags: ["b", "a"] })).toBe(false));
  it("rejects duplicate tags", () => expect(ok({ ...base, tags: ["a", "a"] })).toBe(false));
  it("rejects more than 16 tags", () => {
    const tags = Array.from({ length: 17 }, (_, i) => `t${String.fromCharCode(97 + i)}`);
    expect(ok({ ...base, tags: tags.slice(0, 16) })).toBe(true);
    expect(ok({ ...base, tags })).toBe(false);
  });
  it("rejects an unknown key in content and in origin", () => {
    expect(ok({ ...base, extra: 1 })).toBe(false);
    expect(ok({ ...base, origin: { agent: "x", extra: 1 } })).toBe(false);
  });
  it("rejects bad origin values", () => {
    expect(ok({ ...base, origin: { agent: "" } })).toBe(false);
    expect(ok({ ...base, origin: { agent: "a".repeat(65) } })).toBe(false);
    expect(ok({ ...base, origin: { sessionId: "" } })).toBe(false);
    expect(ok({ ...base, origin: { sessionId: "s".repeat(129) } })).toBe(false);
    expect(ok({ ...base, origin: { sessionId: "s".repeat(128) } })).toBe(true);
  });
  it("rejects an explicit undefined for an optional key (exact optional)", () => {
    expect(ok({ ...base, origin: undefined })).toBe(false);
    expect(ok({ ...base, origin: { agent: undefined } })).toBe(false);
  });
});
