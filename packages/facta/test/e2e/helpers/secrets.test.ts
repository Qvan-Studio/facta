import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Replica } from "./replica.ts";
import { saveArtifacts, secretKeys } from "./secrets.ts";

const made = (fill: number): string => Buffer.alloc(32, fill).toString("base64url");
const FILES = ["A-daemon.log", "A-status.json", "B-daemon.log", "B-status.json", "relay.log"];
const WITHHELD = "withheld: a key file could not be read, so no file can be checked for keys\n";

describe("the logs a failed sync E2E run may show", () => {
  let dir = "";
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "secrets-"));
  });
  afterEach(() => rm(dir, { recursive: true, force: true }));

  async function home(name: "A" | "B", keyFile?: string): Promise<Replica> {
    const path = join(dir, name);
    await mkdir(join(path, "keys"), { recursive: true });
    await mkdir(join(path, "logs"));
    await writeFile(join(path, "logs/daemon.log"), `${name} started with ${made(7)}\n`);
    if (keyFile !== undefined) await writeFile(join(path, "keys/device.json"), keyFile);
    return { name, home: path, lastStatus: () => "{}" } as Replica;
  }

  async function save(replicas: readonly Replica[]): Promise<Record<string, string>> {
    const out = join(dir, "out");
    await saveArtifacts({ dir: out, replicas, relayLog: "relay ready\n", needles: [Buffer.from("factae2e")] });
    const names = (await readdir(out)).sort();
    return Object.fromEntries(await Promise.all(names.map(async (name) => [name, await readFile(join(out, name), "utf8")])));
  }

  const good = JSON.stringify({ device: { signSeed: made(1) }, epochs: [{ key: made(7) }] });

  it.each([
    ["is not JSON", `{"device":{"signSeed":"${made(3)}"`],
    ["has a key of the wrong form", JSON.stringify({ device: { signSeed: "too short" } })],
  ])("are all withheld when a key file %s", async (_, broken) => {
    const saved = await save([await home("A", good), await home("B", broken)]);
    expect(saved).toEqual(Object.fromEntries(FILES.map((name) => [name, WITHHELD])));
  });

  it("are all withheld when a key file cannot be read", async () => {
    const b = await home("B");
    await mkdir(join(b.home, "keys/device.json"));
    const saved = await save([await home("A", good), b]);
    expect(Object.values(saved)).toEqual(FILES.map(() => WITHHELD));
  });

  it("are checked and saved when a home has no key file yet", async () => {
    const saved = await save([await home("A", good), await home("B")]);
    expect(saved["relay.log"]).toBe("relay ready\n");
    expect(saved["A-status.json"]).toBe("{}\n");
    expect(saved["A-daemon.log"]).toBe("withheld: it holds memory text or a key\n"); // it prints A's epoch key
    expect(saved["B-daemon.log"]).toBe("withheld: it holds memory text or a key\n");
  });

  it("reads a key file with null for retiring and epochs like one without them", async () => {
    const device = { signSeed: made(1), kemSeed: made(2) };
    const withNulls = await home("A", JSON.stringify({ device, retiring: null, epochs: null }));
    const without = await home("B", JSON.stringify({ device }));
    expect(await secretKeys(withNulls.home)).toEqual(await secretKeys(without.home));
    expect(await secretKeys(withNulls.home)).toHaveLength(2);
  });
});
