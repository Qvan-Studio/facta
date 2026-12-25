import { randomBytes } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ALL_SLOTS, getSlot, mailbox, putSlot, slotBody } from "./helpers/pairing.ts";
import { listFiles, scanForMarker } from "./helpers/scan.ts";
import { seal } from "./helpers/seal.ts";
import { makeHeader, opId } from "./helpers/signer.ts";
import { putSnapshot, snapshotBlob, snapshotPath } from "./helpers/snapshot.ts";
import { createGroup, push, query, startTestRelay, tempDir, type TestGroup, type TestRelay } from "./helpers/test-relay.ts";

const newMarker = () => `made-up-marker-${randomBytes(12).toString("hex")}`;

type Protect = (text: string) => Uint8Array;

async function snapshotSession(relay: TestRelay, group: TestGroup, marker: string, protect: Protect) {
  const blob = snapshotBlob({ group, n: 1, bundle: protect(`snapshot ${marker}`) });
  expect((await putSnapshot(relay, group, 1, blob)).status).toBe(201);
  expect((await relay.send(group.device, "GET", snapshotPath(group, 1))).status).toBe(200);
  expect((await relay.send(group.device, "GET", `${group.path}/snapshots/latest`)).status).toBe(200);
}

/* Every slot written and read. The mailbox is in memory, so for this part the scan can only catch a
 * relay that starts writing slots to disk or to the logs. */
async function pairingSession(relay: TestRelay, marker: string, protect: Protect) {
  const id = await mailbox(relay);
  for (const slot of ALL_SLOTS) {
    expect((await putSlot(relay, id, slot, slotBody(slot, `${slot} ${marker}`, protect))).status).toBe(201);
    expect((await getSlot(relay, id, slot)).status).toBe(200);
  }
}

/** Group create, pushes, bodies, a delete, a snapshot and a pairing exchange, with `protect` standing in for the client's encryption. */
async function session(marker: string, protect: Protect) {
  const relay = await startTestRelay({ logLevel: "debug" });
  const group = await createGroup(relay);
  const bodies = [3, 4].map((n) => ({
    n,
    structure: protect(`structure ${n} ${marker}`),
    content: protect(`content ${n} ${marker}`),
  }));
  const headers = bodies.map((b) => makeHeader({ group: group.id, author: group.device, ...b }));
  expect((await push(relay, group, group.device, headers)).status).toBe(200);
  for (const body of bodies) {
    for (const part of ["structure", "content"] as const) {
      const url = `${group.path}/bodies/${opId(body.n)}/${part}`;
      expect((await relay.send(group.device, "PUT", url, body[part])).status).toBe(200);
      expect((await relay.send(group.device, "GET", url)).status).toBe(200);
    }
  }
  const del = await relay.send(group.device, "POST", `${group.path}/bodies/delete`, { opIds: [opId(3)] });
  expect(del.status).toBe(200);
  expect((await query(relay, group, group.device)).status).toBe(200);
  await snapshotSession(relay, group, marker, protect);
  await pairingSession(relay, marker, protect);
  return relay;
}

describe("no plaintext on the relay", () => {
  it("holds no form of the marker in the data directory or the logs, running or stopped", async () => {
    const marker = newMarker();
    const relay = await session(marker, seal);
    const files = await listFiles(relay.dataDir);
    expect(files.some((f) => f.endsWith("relay.db-wal"))).toBe(true);
    expect(files.some((f) => f.endsWith(".content"))).toBe(true);
    expect(files.some((f) => f.endsWith(".blob"))).toBe(true);
    expect(relay.logs.length).toBeGreaterThan(0);
    expect(await scanForMarker(relay.dataDir, relay.logs, marker)).toEqual([]);
    await relay.relay.close();
    expect(await scanForMarker(relay.dataDir, relay.logs, marker)).toEqual([]);
  });

  it("control: the same session without encryption is caught", async () => {
    const marker = newMarker();
    const relay = await session(marker, (text) => Buffer.from(text));
    const found = await scanForMarker(relay.dataDir, relay.logs, marker);
    expect(found.filter((f) => f.endsWith(".content"))).toHaveLength(1);
    expect(found.filter((f) => f.endsWith(".structure"))).toHaveLength(2);
    expect(found.filter((f) => f.endsWith(".blob"))).toHaveLength(1);
  });

  it.each(["utf8", "utf16le"] as const)("control: finds %s text in base64 at any alignment, and in logs", async (form) => {
    const marker = newMarker();
    for (const offset of [0, 1, 2]) {
      for (const encoding of ["base64", "base64url"] as const) {
        const dir = await tempDir();
        const bytes = Buffer.concat([Buffer.alloc(offset, 7), Buffer.from(marker, form), Buffer.from("tail")]);
        await writeFile(join(dir, "file"), bytes.toString(encoding));
        expect(await scanForMarker(dir, [], marker), `${encoding} ${offset}`).toHaveLength(1);
        expect(await scanForMarker(await tempDir(), [bytes.toString(encoding)], marker)).toEqual(["logs"]);
      }
    }
  });
});
