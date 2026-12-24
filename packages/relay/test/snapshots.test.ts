import { mkdir, readdir, writeFile } from "node:fs/promises";
import { connect } from "node:net";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { b64uDecode, LatestSnapshotsResponseSchema, toHex } from "@qvan-studio/facta-protocol";
import { describe, expect, it } from "vitest";
import { testKey } from "./helpers/signer.ts";
import { manifestBytes, putSnapshot, snapshotBlob, snapshotId, snapshotPath } from "./helpers/snapshot.ts";
import { createGroup, errorCode, startTestRelay, type Reply, type TestGroup, type TestRelay } from "./helpers/test-relay.ts";

async function setup(config: Parameters<typeof startTestRelay>[0] = {}) {
  const relay = await startTestRelay(config);
  return { relay, group: await createGroup(relay) };
}

const groupDir = (relay: TestRelay, group: TestGroup): string =>
  join(relay.dataDir, "snapshots", toHex(b64uDecode(group.id) ?? new Uint8Array()));

const latest = async (relay: TestRelay, group: TestGroup) => {
  const reply = await relay.send(group.device, "GET", `${group.path}/snapshots/latest`);
  expect(reply.status).toBe(200);
  return LatestSnapshotsResponseSchema.parse(reply.json()).snapshots;
};

const outcome = (reply: Reply) => [reply.status, errorCode(reply)];

function bytesUsed(relay: TestRelay): number {
  const db = new DatabaseSync(join(relay.dataDir, "relay.db"));
  try {
    return (db.prepare("SELECT bytes_used AS n FROM groups").get() as { n: number }).n;
  } finally {
    db.close();
  }
}

describe("snapshot upload and download", () => {
  it("stores the blob, lists its manifest and returns the stored bytes", async () => {
    const { relay, group } = await setup();
    const blob = snapshotBlob({ group, n: 1 });
    expect((await putSnapshot(relay, group, 1, blob)).status).toBe(201);
    const sent = JSON.parse(Buffer.from(blob).toString()) as { manifest: unknown; signature: string };
    expect(await latest(relay, group)).toEqual([
      { id: snapshotId(1), manifest: sent.manifest, signature: sent.signature, size: blob.length },
    ]);
    const reply = await relay.send(group.device, "GET", snapshotPath(group, 1));
    expect(reply.status).toBe(200);
    expect(reply.headers["content-type"]).toBe("application/octet-stream");
    expect(reply.bytes.equals(Buffer.from(blob))).toBe(true);
    expect(await readdir(groupDir(relay, group))).toEqual([`${snapshotId(1)}.blob`]);
  });

  it("keeps the two newest by upload, deleting the oldest row, file and bytes", async () => {
    const { relay, group } = await setup();
    const before = bytesUsed(relay);
    // Uploaded out of id order: "newest" is the upload order, not the id.
    for (const n of [9, 1, 5]) expect((await putSnapshot(relay, group, n)).status).toBe(201);
    expect((await latest(relay, group)).map((s) => s.id)).toEqual([snapshotId(5), snapshotId(1)]);
    expect((await readdir(groupDir(relay, group))).sort()).toEqual([`${snapshotId(1)}.blob`, `${snapshotId(5)}.blob`]);
    expect(outcome(await relay.send(group.device, "GET", snapshotPath(group, 9)))).toEqual([404, "not-found"]);
    const stored = (blob: Uint8Array) => blob.length + manifestBytes(blob);
    const kept = [1, 5].reduce((sum, n) => sum + stored(snapshotBlob({ group, n })), 0);
    // The sealed bundle's length does not depend on its random nonce and key.
    expect(bytesUsed(relay)).toBe(before + kept);
  });

  it("answers 409 for an id that exists", async () => {
    const { relay, group } = await setup();
    expect((await putSnapshot(relay, group, 1)).status).toBe(201);
    expect(outcome(await putSnapshot(relay, group, 1))).toEqual([409, "conflict"]);
    expect(await latest(relay, group)).toHaveLength(1);
  });

  it("lists nothing for a group with no snapshot", async () => {
    const { relay, group } = await setup();
    expect(await latest(relay, group)).toEqual([]);
  });
});

describe("who may upload", () => {
  it("answers 403 when the producer is not the request signer", async () => {
    const { relay, group } = await setup();
    const blob = snapshotBlob({ group, n: 1, producer: testKey("deviceB").publicKey });
    expect(outcome(await putSnapshot(relay, group, 1, blob))).toEqual([403, "forbidden"]);
    expect(await latest(relay, group)).toEqual([]);
  });

  it("answers 401 to an untrusted signer and 403 to the recovery key", async () => {
    const { relay, group } = await setup();
    for (const [key, expected] of [[testKey("deviceB"), 401], [group.recovery, 403]] as const) {
      const blob = snapshotBlob({ group, n: 1, producer: key.publicKey });
      expect((await relay.send(key, "PUT", snapshotPath(group, 1), blob)).status).toBe(expected);
      expect((await relay.send(key, "GET", `${group.path}/snapshots/latest`)).status).toBe(expected);
    }
  });

  it("refuses an untrusted claimed signer before reading the body", async () => {
    const { relay, group } = await setup();
    // Only the head is sent: without the early check the relay would wait for 1,000 bytes.
    const socket = connect(relay.relay.port, "127.0.0.1");
    const answer = new Promise<string>((done) => socket.once("data", (chunk: Buffer) => done(chunk.toString())));
    const signer = testKey("deviceB").publicKey;
    socket.write(`PUT ${snapshotPath(group, 1)} HTTP/1.1\r\nfacta-device: ${signer}\r\ncontent-length: 1000\r\n\r\n`);
    try {
      expect(await answer).toMatch(/^HTTP\/1\.1 401 /);
    } finally {
      socket.destroy();
    }
  });
});

describe("what an upload must hold", () => {
  const badBodies: ReadonlyArray<readonly [string, (group: TestGroup) => Uint8Array]> = [
    ["another snapshot id", (group) => snapshotBlob({ group, n: 1, id: snapshotId(2) })],
    ["another group", (group) => snapshotBlob({ group, n: 1, syncGroupId: "AAAAAAAAAAAAAAAAAAAAAA" })],
    ["no signature", () => Buffer.from('{"manifest":{"v":1}}')],
    ["not JSON", () => Buffer.from("made-up bytes")],
  ];

  it.each(badBodies)("answers 400 for %s", async (_name, body) => {
    const { relay, group } = await setup();
    expect(outcome(await putSnapshot(relay, group, 1, body(group)))).toEqual([400, "invalid-request"]);
    expect(await latest(relay, group)).toEqual([]);
  });

  it("answers 400, not 500, for a manifest nested too deeply to store", async () => {
    const { relay, group } = await setup();
    const depth = 100_000;
    const plain = Buffer.from(snapshotBlob({ group, n: 1 })).toString();
    const nested = plain.replace('"headerCount":1', `"headerCount":${"[".repeat(depth)}${"]".repeat(depth)}`);
    expect(outcome(await putSnapshot(relay, group, 1, Buffer.from(nested)))).toEqual([400, "invalid-request"]);
  });

  it("answers 400 for a malformed snapshot id and never touches a path", async () => {
    const { relay, group } = await setup();
    for (const id of ["..%2F..%2Fescape", "nope"]) {
      const reply = await relay.send(group.device, "GET", `${group.path}/snapshots/${id}`);
      expect(outcome(reply)).toEqual([400, "invalid-request"]);
    }
  });

  it("answers 413 over --max-snapshot-bytes, which is apart from the body cap", async () => {
    const blobLength = 2_000;
    const { relay, group } = await setup({ maxSnapshotBytes: blobLength, maxBodyBytes: 10 });
    const fitting = snapshotBlob({ group, n: 1, bundle: new Uint8Array(1_000) });
    expect(fitting.length).toBeLessThanOrEqual(blobLength);
    expect((await putSnapshot(relay, group, 1, fitting)).status).toBe(201);
    const over = snapshotBlob({ group, n: 2, bundle: new Uint8Array(2_000) });
    expect(outcome(await putSnapshot(relay, group, 2, over))).toEqual([413, "payload-too-large"]);
    expect(await latest(relay, group)).toHaveLength(1);
  });
});

describe("snapshots and the storage quota", () => {
  it("answers 429 over the quota, counting the snapshot the upload replaces", async () => {
    const bundle = new Uint8Array(3_000);
    const { relay, group } = await setup();
    const blob = snapshotBlob({ group, n: 1, bundle });
    const size = blob.length + manifestBytes(blob);
    const config = { maxGroupBytes: bytesUsed(relay) + 2 * size + 100 };
    await relay.relay.close();
    const small = await startTestRelay(config, relay.dataDir);
    const upload = (n: number, extra = 0) =>
      putSnapshot(small, group, n, snapshotBlob({ group, n, bundle: new Uint8Array(bundle.length + extra) }));
    expect((await upload(1)).status).toBe(201);
    expect((await upload(2)).status).toBe(201);
    const tooBig = await upload(3, 300);
    expect([...outcome(tooBig), tooBig.headers["retry-after"]]).toEqual([429, "quota-exceeded", "3600"]);
    expect(await readdir(groupDir(small, group))).toHaveLength(2);
    expect((await upload(3)).status).toBe(201); // the oldest makes room
  });
});

describe("snapshot files", () => {
  it("sweeps a file with no row at startup and leaves other files alone", async () => {
    const { relay, group } = await setup();
    expect((await putSnapshot(relay, group, 1)).status).toBe(201);
    await relay.relay.close();
    const dir = groupDir(relay, group);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, `${snapshotId(2)}.blob`), "made-up leftover");
    await writeFile(join(dir, "keep-me.txt"), "x");
    await startTestRelay({}, relay.dataDir);
    expect((await readdir(dir)).sort()).toEqual(["keep-me.txt", `${snapshotId(1)}.blob`].sort());
  });

  it("upgrades a database from the first schema", async () => {
    const { relay, group } = await setup();
    await relay.relay.close();
    const db = new DatabaseSync(join(relay.dataDir, "relay.db"));
    db.exec("DROP TABLE snapshots; DELETE FROM schema_version WHERE version = 2");
    db.close();
    const upgraded = await startTestRelay({}, relay.dataDir);
    expect((await putSnapshot(upgraded, group, 1)).status).toBe(201);
  });
});
