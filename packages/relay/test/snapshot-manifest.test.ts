/*
 * The manifest is kept beside the blob and sent whole in every listing, so it has limits of its
 * own: whatever the relay accepts, it must be able to list.
 */
import { LatestSnapshotsResponseSchema } from "@qvan-studio/facta-protocol";
import { describe, expect, it } from "vitest";
import { MAX_MANIFEST_BYTES, MAX_MANIFEST_DEPTH } from "../src/services/snapshot-service.ts";
import { groupId, hlcAt } from "./helpers/signer.ts";
import { manifestBytes, putSnapshot, snapshotBlob } from "./helpers/snapshot.ts";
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

/** A manifest whose deepest value is `depth` objects and arrays down, the manifest being one. */
function deepBlob(group: TestGroup, n: number, depth: number): Buffer {
  const arrays = "[".repeat(depth - 1) + "]".repeat(depth - 1);
  const plain = Buffer.from(snapshotBlob({ group, n, extra: { deep: 0 } })).toString();
  return Buffer.from(plain.replace('"deep":0', `"deep":${arrays}`));
}

/** A blob whose manifest, as stored, is exactly `bytes` long; `é` takes two of them. */
function sizedBlob(group: TestGroup, n: number, bytes: number): Uint8Array {
  const room = bytes - manifestBytes(snapshotBlob({ group, n, extra: { pad: "" } }));
  const pad = "é".repeat(Math.floor(room / 2)) + "a".repeat(room % 2);
  return snapshotBlob({ group, n, extra: { pad } });
}

const refused = async (relay: TestRelay, group: TestGroup, blob: Uint8Array) => {
  const reply = await putSnapshot(relay, group, 1, blob);
  expect(await listed(relay, group)).toEqual([]);
  return [reply.status, errorCode(reply)];
};

describe("the manifest's depth", () => {
  it("lists two manifests at the limit", async () => {
    const { relay, group } = await setup();
    for (const n of [1, 2]) expect((await putSnapshot(relay, group, n, deepBlob(group, n, MAX_MANIFEST_DEPTH))).status).toBe(201);
    expect(await listed(relay, group)).toHaveLength(2);
  });

  // 5,975 used to be stored and then fail every listing; 100,000 cannot even be serialised.
  it.each([MAX_MANIFEST_DEPTH + 1, 5_975, 100_000])("answers 400 at depth %i", async (depth) => {
    const { relay, group } = await setup();
    expect(await refused(relay, group, deepBlob(group, 1, depth))).toEqual([400, "invalid-request"]);
  });
});

describe("the manifest's size", () => {
  it("lists two manifests at the limit", async () => {
    const { relay, group } = await setup();
    for (const n of [1, 2]) {
      const blob = sizedBlob(group, n, MAX_MANIFEST_BYTES);
      expect(manifestBytes(blob)).toBe(MAX_MANIFEST_BYTES);
      expect((await putSnapshot(relay, group, n, blob)).status).toBe(201);
    }
    expect(await listed(relay, group)).toHaveLength(2);
  });

  it("answers 413 one byte over it", async () => {
    const { relay, group } = await setup();
    const blob = sizedBlob(group, 1, MAX_MANIFEST_BYTES + 1);
    expect(await refused(relay, group, blob)).toEqual([413, "payload-too-large"]);
  });

  // The manifest of the snapshot format (#35): its frontier has one entry per device.
  it("holds a snapshot manifest with a frontier of 900 devices", async () => {
    const { relay, group } = await setup();
    const hash = "A".repeat(43);
    const extra = {
      createdHlc: hlcAt(1),
      frontier: Object.fromEntries(Array.from({ length: 900 }, (_, i) => [`${groupId(i % 256)}${i}`.padEnd(43, "A"), hlcAt(i)])),
      headerCount: 10_000,
      merkleRoot: hash,
      heads: { sha256: hash, size: 1_000 },
    };
    expect((await putSnapshot(relay, group, 1, snapshotBlob({ group, n: 1, extra }))).status).toBe(201);
    expect(await listed(relay, group)).toHaveLength(1);
  });
});
