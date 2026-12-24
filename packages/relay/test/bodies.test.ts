import { readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { blobPath } from "../src/storage/blob-files.ts";
import { makeHeader, opId, testKey } from "./helpers/signer.ts";
import { createGroup, errorCode, push, startTestRelay } from "./helpers/test-relay.ts";

const structure = Buffer.from("made-up structure ciphertext");
const content = Buffer.from("made-up content ciphertext");

async function setup() {
  const relay = await startTestRelay();
  const group = await createGroup(relay);
  const header = makeHeader({ group: group.id, n: 3, author: group.device, structure, content });
  const url = (part: string, n = 3) => `${group.path}/bodies/${opId(n)}/${part}`;
  const put = (part: string, bytes: Uint8Array, n = 3) => relay.send(group.device, "PUT", url(part, n), bytes);
  const get = (part: string, n = 3) => relay.send(group.device, "GET", url(part, n));
  return { relay, group, header, url, put, get };
}

async function pushed() {
  const s = await setup();
  expect((await push(s.relay, s.group, s.group.device, [s.header])).status).toBe(200);
  return s;
}

describe("body blobs", () => {
  it("answers 404 not-found to a PUT or GET before the header exists", async () => {
    const { put, get } = await setup();
    for (const reply of [await put("content", content), await get("content")]) {
      expect(reply.status).toBe(404);
      expect(errorCode(reply)).toBe("not-found");
    }
  });

  it("answers 409 hash-mismatch to bytes that are not the header's", async () => {
    const { put } = await pushed();
    for (const reply of [await put("content", structure), await put("structure", content)]) {
      expect(reply.status).toBe(409);
      expect(errorCode(reply)).toBe("hash-mismatch");
    }
  });

  it("stores each part once and returns the same bytes", async () => {
    const { put, get } = await pushed();
    const missing = await get("content");
    expect([missing.status, errorCode(missing)]).toEqual([404, "not-uploaded"]);
    expect((await put("content", content)).json()).toEqual({ stored: true });
    expect((await put("content", content)).json()).toEqual({ stored: false });
    const reply = await get("content");
    expect(reply.status).toBe(200);
    expect(reply.headers["content-type"]).toBe("application/octet-stream");
    expect(reply.bytes).toEqual(content);
  });

  it("stores once when the same body arrives many times at once", async () => {
    const { put, relay } = await pushed();
    const replies = await Promise.all([1, 2, 3, 4, 5].map(() => put("content", content)));
    expect(replies.map((r) => (r.json() as { stored: boolean }).stored).sort()).toEqual([false, false, false, false, true]);
    expect(await readdir(join(relay.dataDir, "tmp"))).toEqual([]);
  });

  it.each(["not-a-uuid", "..%2F..%2Frelay.db", "%2e%2e"])("answers 400 to the op id %s", async (bad) => {
    const { relay, group } = await pushed();
    const path = `${group.path}/bodies/${bad}/content`;
    for (const reply of [await relay.send(group.device, "PUT", path, content), await relay.send(group.device, "GET", path)]) {
      expect(reply.status).toBe(400);
    }
  });

  it("answers 400 to an unknown part or a traversal group id, and 401 without a signature", async () => {
    const { relay, group, url } = await pushed();
    expect((await relay.send(group.device, "GET", url("other"))).status).toBe(400);
    const traversal = `/v1/groups/..%2F..%2Fetc/bodies/${opId(3)}/content`;
    expect((await relay.send(group.device, "GET", traversal)).status).toBe(400);
    expect((await relay.raw({ method: "GET", path: traversal })).status).toBe(401);
  });

  it("lets no other group or signer read a body", async () => {
    const { relay, put, url } = await pushed();
    await put("content", content);
    expect((await relay.send(testKey("deviceB"), "GET", url("content"))).status).toBe(401);
  });

  it("removes files without a present row at startup and keeps the rest", async () => {
    const { relay, group, put } = await pushed();
    await put("content", content);
    await relay.relay.close();
    const orphan = blobPath(relay.dataDir, group.id, opId(3), "structure");
    await writeFile(orphan, "left by a crash");
    await startTestRelay({}, relay.dataDir);
    const dir = join(orphan, "..");
    expect(await readdir(dir)).toEqual([`${opId(3)}.content`]);
  });

  it("answers 500 without details when a stored file has vanished", async () => {
    const { relay, group, put, get } = await pushed();
    await put("content", content);
    await rm(blobPath(relay.dataDir, group.id, opId(3), "content"));
    const reply = await get("content");
    expect([reply.status, errorCode(reply)]).toEqual([500, "internal"]);
    expect(reply.bytes.toString()).not.toContain(relay.dataDir);
  });
});
