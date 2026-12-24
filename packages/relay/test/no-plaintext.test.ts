import { randomBytes } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { listFiles, scanForMarker } from "./helpers/scan.ts";
import { seal } from "./helpers/seal.ts";
import { makeHeader, opId } from "./helpers/signer.ts";
import { createGroup, push, query, startTestRelay, tempDir } from "./helpers/test-relay.ts";

const newMarker = () => `made-up-marker-${randomBytes(12).toString("hex")}`;

/** Group create, pushes, bodies and a delete, with `protect` standing in for the client's encryption. */
async function session(marker: string, protect: (text: string) => Uint8Array) {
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
  return relay;
}

describe("no plaintext on the relay", () => {
  it("holds no form of the marker in the data directory or the logs, running or stopped", async () => {
    const marker = newMarker();
    const relay = await session(marker, seal);
    const files = await listFiles(relay.dataDir);
    expect(files.some((f) => f.endsWith("relay.db-wal"))).toBe(true);
    expect(files.some((f) => f.endsWith(".content"))).toBe(true);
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
