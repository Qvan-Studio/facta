import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { makeReplica, type Connect } from "../../app/sync/replica.ts";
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
