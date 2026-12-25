import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CTX, enroll, makeReplica, SCOPE, startGroup, type Connect } from "../../app/sync/replica.ts";
import { twoReplicaScenario } from "../../app/sync/scenario.ts";
import { httpTransport, useRelays } from "../../support/relay.ts";
import { useTempDirs } from "../../support/temp-dir.ts";

const MARKER = "plaintext-marker-7f3a";

async function filesUnder(dir: string): Promise<Buffer[]> {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true });
  return Promise.all(entries.filter((e) => e.isFile()).map((e) => readFile(join(e.parentPath, e.name))));
}

describe("two replicas over a real relay", () => {
  const relays = useRelays();
  const tempDir = useTempDirs();

  it("converge when content was forgotten before it was uploaded", async () => {
    const { url } = await relays();
    const connect: Connect = ({ deviceId, syncGroupId, crypto }) =>
      httpTransport({ baseUrl: url, syncGroupId, deviceId, sign: (message) => crypto.sign(message) });
    const a = await makeReplica(await tempDir(), connect);
    const b = await makeReplica(await tempDir(), connect);
    await startGroup(a);
    await a.sync.registerGroup();
    await enroll(a, b);
    const { id } = await a.memory.remember(CTX, { text: MARKER, scope: SCOPE, source: "manual" });
    await a.memory.forget(CTX, { id });

    await a.sync.push();
    expect(await b.sync.pull()).toMatchObject({ rejected: 0, held: 0 });
    expect(await b.transport.getBody(id, "content")).toEqual({ kind: "gone" });
    expect(await b.store.memories.get(id)).toEqual(await a.store.memories.get(id));
  });

  it("converge over HTTP, and the relay holds no plaintext", async () => {
    const { url, dataDir } = await relays();
    const connect: Connect = ({ deviceId, syncGroupId, crypto }) =>
      httpTransport({ baseUrl: url, syncGroupId, deviceId, sign: (message) => crypto.sign(message) });
    const a = await makeReplica(await tempDir(), connect);
    const b = await makeReplica(await tempDir(), connect);

    await twoReplicaScenario(a, b, MARKER);

    const stored = await filesUnder(dataDir);
    expect(stored.length).toBeGreaterThan(0);
    for (const bytes of stored) {
      expect(bytes.includes(MARKER)).toBe(false);
      expect(bytes.includes("repo:acme/widgets")).toBe(false);
    }
  });
});
