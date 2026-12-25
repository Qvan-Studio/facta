/*
 * The relay never parses a whole snapshot: a few bytes of JSON can expand to hundreds of bytes of
 * heap. It reads the manifest and the signature and leaves the rest to the receiving client.
 */
import { b64uEncode, LatestSnapshotsResponseSchema } from "@qvan-studio/facta-protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { putSnapshot, snapshotBlob, snapshotPath } from "./helpers/snapshot.ts";
import { createGroup, errorCode, startTestRelay, type TestGroup, type TestRelay } from "./helpers/test-relay.ts";

async function setup() {
  const relay = await startTestRelay();
  return { relay, group: await createGroup(relay) };
}

async function listed(relay: TestRelay, group: TestGroup) {
  const reply = await relay.send(group.device, "GET", `${group.path}/snapshots/latest`);
  expect(reply.status).toBe(200);
  return LatestSnapshotsResponseSchema.parse(reply.json()).snapshots;
}

/** The members of a good upload, as text, so a test can put anything around them. */
function members(group: TestGroup) {
  const blob = Buffer.from(snapshotBlob({ group, n: 1 })).toString();
  const sent = JSON.parse(blob) as { manifest: unknown; signature: string };
  return {
    sent,
    manifest: `"manifest":${JSON.stringify(sent.manifest)}`,
    signature: `"signature":${JSON.stringify(sent.signature)}`,
  };
}

const object = (...parts: string[]): Buffer => Buffer.from(`{${parts.join(",")}}`);

/** Uploads `blob` and returns the longest text the process handed to JSON.parse while it did. */
async function upload(relay: TestRelay, group: TestGroup, blob: Uint8Array) {
  const parse = vi.spyOn(JSON, "parse");
  const reply = await putSnapshot(relay, group, 1, blob);
  const longestParsed = Math.max(0, ...parse.mock.calls.map(([text]) => String(text).length));
  parse.mockRestore();
  return { reply, longestParsed };
}

afterEach(() => void vi.restoreAllMocks());

// Scaled down from the sizes that exhaust a heap: what matters is that neither is ever parsed.
const DEEP = `${"[".repeat(500_000)}${"]".repeat(500_000)}`;
const MANY = `[${"{},".repeat(300_000)}{}]`;

describe("an extra field that would expand", () => {
  it.each([
    ["nested arrays", DEEP],
    ["many small objects", MANY],
  ])("is never parsed: %s before and after the manifest", async (_name, value) => {
    const { relay, group } = await setup();
    const { sent, manifest, signature } = members(group);
    const blob = object(`"bundle":${value}`, manifest, signature, `"more":${value}`);
    const { reply, longestParsed } = await upload(relay, group, blob);
    expect(reply.status).toBe(201);
    expect(longestParsed).toBeLessThan(10_000);
    expect(await listed(relay, group)).toMatchObject([{ manifest: sent.manifest, size: blob.length }]);
  });

  it("is not parsed as a member name", async () => {
    const { relay, group } = await setup();
    const { manifest, signature } = members(group);
    const blob = object(manifest, signature, `"\\u0061${"a".repeat(900_000)}":1`);
    const { reply, longestParsed } = await upload(relay, group, blob);
    expect(reply.status).toBe(201);
    expect(longestParsed).toBeLessThan(10_000);
  });

  it("is not parsed in place of the manifest or the signature", async () => {
    const { relay, group } = await setup();
    const { manifest, signature } = members(group);
    const huge = [object(`"manifest":${MANY}`, signature), object(manifest, `"signature":${MANY}`)];
    for (const [i, blob] of huge.entries()) {
      const { reply, longestParsed } = await upload(relay, group, blob);
      expect([reply.status, errorCode(reply)]).toEqual(i === 0 ? [413, "payload-too-large"] : [400, "invalid-request"]);
      expect(longestParsed).toBeLessThan(10_000);
    }
  });
});

const refusals: ReadonlyArray<readonly [string, (m: ReturnType<typeof members>) => Uint8Array]> = [
  ["an empty body", () => new Uint8Array()],
  ["no manifest", (m) => object(m.signature)],
  ["no signature", (m) => object(m.manifest)],
  ["a manifest that is not JSON", (m) => object('"manifest":{"v":1]', m.signature)],
  ["a second manifest", (m) => object(m.manifest, m.signature, '"manifest":{}')],
  ["a second manifest written with an escape", (m) => object(m.manifest, m.signature, '"\\u006danifest":{}')],
  ["a second signature", (m) => object(m.manifest, m.signature, '"sign\\u0061ture":""')],
  ["a manifest only inside another member", (m) => object(`"bundle":{${m.manifest}}`, m.signature)],
  ["a truncated body", (m) => object(m.manifest, m.signature).subarray(0, -1)],
  ["something after the object", (m) => Buffer.concat([object(m.manifest, m.signature), Buffer.from("{}")])],
  ["a byte order mark", (m) => Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), object(m.manifest, m.signature)])],
  ["bytes that are not UTF-8", (m) => Buffer.concat([object(m.manifest, m.signature, '"bundle":"').subarray(0, -1), Buffer.from([0xff, 0x22, 0x7d])])],
];

describe("a body the relay cannot read", () => {
  it.each(refusals)("answers 400 to %s", async (_name, body) => {
    const { relay, group } = await setup();
    const reply = await putSnapshot(relay, group, 1, body(members(group)));
    expect([reply.status, errorCode(reply)]).toEqual([400, "invalid-request"]);
    expect(await listed(relay, group)).toEqual([]);
  });
});

describe("a body the relay can read", () => {
  it("may carry brackets, quotes and escapes in its strings and names", async () => {
    const { relay, group } = await setup();
    const { sent, signature } = members(group);
    const manifest = { ...(sent.manifest as object), note: 'a "quoted" }]{[ \\ value', uni: "é🜁" };
    const tricky = JSON.stringify('},"manifest":{"v":2} \\"');
    const blob = object(`"bun\\"dle}":${tricky}`, `"m\\u0061nifest":${JSON.stringify(manifest)}`, signature);
    expect((await putSnapshot(relay, group, 1, Buffer.concat([blob, Buffer.from(" \r\n\t")]))).status).toBe(201);
    expect(await listed(relay, group)).toMatchObject([{ manifest, signature: sent.signature }]);
  });

  it("is stored byte for byte, whatever its opaque part holds", async () => {
    const { relay, group } = await setup();
    const { manifest, signature } = members(group);
    const blob = object(manifest, signature, `"bundle":"${b64uEncode(new Uint8Array(32))}"`, '"later":[tru,,1}');
    expect((await putSnapshot(relay, group, 1, blob)).status).toBe(201);
    const reply = await relay.send(group.device, "GET", snapshotPath(group, 1));
    expect(reply.bytes.equals(blob)).toBe(true);
  });
});
