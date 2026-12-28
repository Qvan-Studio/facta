import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { waitForConvergence, waitForIndexing, waitForStatus } from "./helpers/converge.ts";
import type { Recalled } from "./helpers/mcp-client.ts";
import { installPackage } from "./helpers/package.ts";
import { pair } from "./helpers/pairing.ts";
import { checkDecoys, createWorld, type World } from "./helpers/processes.ts";
import { freePort, startRelay, type RelayProcess } from "./helpers/relay-process.ts";
import { createReplica, type Replica } from "./helpers/replica.ts";
import { byteVariants, findNeedles, listFiles, needleVariants, scanDir } from "./helpers/scan-plaintext.ts";
import { saveArtifacts, secretKeys } from "./helpers/secrets.ts";

/*
 * The shipped programs end to end: `facta relay`, two `facta daemon`s with their own homes and keys, `pair`/`join`, the MCP
 * shim and `status --json`. Run it with `bun run test:e2e:sync` after `bun run build`.
 */

const MARK = `factae2e${randomBytes(8).toString("hex")}`;
const REPO_SCOPE = `repo:acme/${MARK}`;
const TAG = `${MARK}-tag`;
const OFFLINE_WITHIN_MS = 10_000;
/** After an outage each daemon first waits out its own retry delay, which doubles with every failure. */
const HEALS_WITHIN_MS = 180_000;

describe("two replicas through a self-hosted relay", () => {
  let world: World;
  let relay: RelayProcess;
  let a: Replica;
  let b: Replica;
  let relayData = "";

  beforeAll(async () => {
    world = await createWorld();
    await checkDecoys(world);
    const entry = await installPackage(world.root);
    const repo = join(world.root, "repo");
    await mkdir(join(repo, ".git"), { recursive: true });
    await writeFile(join(repo, ".git/config"), `[remote "origin"]\n\turl = https://github.com/acme/${MARK}.git\n`); // never fetched
    relayData = join(world.root, "relay-data");
    a = await createReplica({ name: "A", root: world.root, entry, repo });
    b = await createReplica({ name: "B", root: world.root, entry, repo });
    relay = await startRelay({ entry, root: world.root, dataDir: relayData, port: await freePort() });
  });

  afterAll(async () => {
    try {
      const dir = process.env.FACTA_E2E_ARTIFACTS;
      const replicas = [a, b].filter((replica) => replica !== undefined);
      if (dir !== undefined) await saveArtifacts({ dir, replicas, relayLog: relay?.log() ?? "", needles: needleVariants(MARK) });
      await Promise.allSettled(replicas.map((replica) => replica.close()));
    } finally {
      await world?.destroy();
    }
  });

  async function step<T>(name: string, run: () => Promise<T>): Promise<T> {
    const started = Date.now();
    const result = await run();
    process.stdout.write(`sync e2e: ${name} (${Date.now() - started} ms)\n`);
    return result;
  }

  async function recalled(replica: Replica, text: string): Promise<Recalled | undefined> {
    return (await (await replica.mcp()).recall(text)).find((memory) => memory.text === text);
  }

  const texts = {
    m1: `Use pnpm in this repo ${MARK}-1`,
    m1Revised: `Use pnpm 10 and never npm here ${MARK}-1b`,
    m1OnA: `Version A: packages come from bun ${MARK}-1c`,
    m1OnB: `Version B: packages come from yarn ${MARK}-1d`,
    m2: `${MARK}-2 Prefer small pull requests`,
    m3: `Deploys go out on Tuesday mornings ${MARK}-3`,
    m4: `The staging database is reset every night ${MARK}-4`,
    m5: `Integration tests need Docker ${MARK}-5`,
    m6: `Release notes live in the wiki ${MARK}-6`,
  };
  const inRepo = { scope: "repo", tags: [TAG] } as const;

  it("converges after outages, resolves a fork and a Forget against a Pin, and leaves nothing readable on the relay", async () => {
    await step("init and start both daemons", async () => {
      await a.init({ relay: relay.url });
      await b.init({});
      await Promise.all([a.startDaemon(), b.startDaemon()]);
    });
    await step("pair", async () => {
      const digits = await pair(a, b, relay.url);
      expect(digits.a).toBe(digits.b);
      await waitForConvergence(a, b);
      expect((await b.status()).sync.frontier).not.toEqual({}); // A's first ops: B has written none
    });

    const [m1, m2] = await step("A remembers, B recalls", async () => {
      const onA = await a.mcp();
      const first = await onA.remember(texts.m1, inRepo);
      expect(first.scope).toBe(REPO_SCOPE);
      const second = await onA.remember(texts.m2, { scope: "global" });
      await waitForConvergence(a, b);
      await waitForIndexing(b);
      expect(await recalled(b, texts.m1)).toMatchObject({ id: first.id, scope: REPO_SCOPE });
      return [first.id, second.id];
    });

    const m3 = await step("B pins and remembers", async () => {
      const onB = await b.mcp();
      await onB.pin(m1);
      const { id } = await onB.remember(texts.m3, inRepo);
      await waitForConvergence(a, b);
      expect(Object.keys((await a.status()).sync.frontier)).toHaveLength(2);
      return id;
    });

    const revised = await step("A writes while B's daemon is stopped", async () => {
      await b.stopDaemon();
      const onA = await a.mcp();
      const { id, revisedId } = await onA.update(m1, texts.m1Revised);
      expect(revisedId).toBe(m1);
      await onA.forget(m3);
      await onA.remember(texts.m4, inRepo);
      await waitForStatus(a, "everything pushed", 30_000, ({ sync }) => sync.outbound.count === 0);
      return id;
    });
    await step("B catches up", async () => {
      await b.startDaemon();
      await waitForConvergence(a, b);
      await waitForIndexing(b);
      expect(await recalled(b, texts.m3)).toBeUndefined();
      expect(await recalled(b, texts.m4)).toBeDefined();
      expect(await recalled(b, texts.m1Revised)).toMatchObject({ id: revised, pinned: true });
      expect(await (await b.mcp()).liveVersions(m1)).toEqual([revised]);
      await waitForConvergence(a, b); // B's first recalls are ops too
    });

    const heads = await step("both write while the relay is down", async () => {
      await relay.stop();
      await Promise.all([a, b].map((replica) => waitForStatus(replica, "offline", OFFLINE_WITHIN_MS, ({ sync }) => sync.state === "offline")));
      const [onA, onB] = [await a.mcp(), await b.mcp()];
      const [forkA, forkB] = [await onA.update(m1, texts.m1OnA), await onB.update(m1, texts.m1OnB)];
      expect([forkA.revisedId, forkB.revisedId]).toEqual([revised, revised]); // a fork, whatever comes first
      await onA.forget(m2);
      await onB.pin(m2); // B has not seen the Forget: a pin of a forgotten memory fails
      await onA.remember(texts.m6, inRepo);
      await onB.remember(texts.m5, inRepo);
      // Committed on each side and nowhere else: exactly these wait to be sent.
      const waiting = async (replica: Replica) => (await replica.status()).sync.outbound.items.map(({ type }) => type).sort();
      expect(await waiting(a)).toEqual(["forget/v1", "remember/v1", "revise/v1"]);
      expect(await waiting(b)).toEqual(["pin/v1", "remember/v1", "revise/v1"]);
      return [forkA.id, forkB.id].sort();
    });
    await step("the relay is back", async () => {
      await relay.restart();
      await waitForConvergence(a, b, HEALS_WITHIN_MS);
    });

    await step("both agree on what the memories are", async () => {
      const winners: string[] = [];
      for (const replica of [a, b]) {
        await waitForIndexing(replica);
        const { sync } = await replica.status();
        expect(sync.forks).toHaveLength(1);
        const { winnerId, demotedId } = sync.forks[0] as (typeof sync.forks)[number];
        expect([winnerId, demotedId].sort()).toEqual(heads);
        expect(await (await replica.mcp()).liveVersions(m1)).toEqual([winnerId]);
        const kept = (await Promise.all([recalled(replica, texts.m1OnA), recalled(replica, texts.m1OnB)])).filter((memory) => memory !== undefined);
        expect(kept).toEqual([expect.objectContaining({ id: winnerId, pinned: true })]);
        for (const gone of [texts.m2, texts.m3]) expect(await recalled(replica, gone)).toBeUndefined();
        for (const there of [texts.m4, texts.m5, texts.m6]) expect(await recalled(replica, there), there).toBeDefined();
        winners.push(winnerId);
      }
      expect(winners[0]).toBe(winners[1]);
      await waitForConvergence(a, b);
    });

    await step("nothing readable on the relay", async () => {
      const [keysOfA, keysOfB] = [await secretKeys(a.home), await secretKeys(b.home)];
      expect(Math.min(keysOfA.length, keysOfB.length)).toBeGreaterThanOrEqual(3); // two seeds and an epoch key
      const keys = [...keysOfA, ...keysOfB];
      const needles = [MARK, REPO_SCOPE, "global"].flatMap(needleVariants).concat(keys.flatMap(byteVariants));
      const scan = async (): Promise<unknown[]> => [...(await scanDir(relayData, needles)), ...findNeedles(Buffer.from(relay.log()), needles)];
      expect(await listFiles(relayData)).toContain("relay.db-wal"); // while the relay runs, its latest writes are only here
      expect(await scan()).toEqual([]);
      await a.stopDaemon();
      await b.stopDaemon();
      await relay.stop();
      const files = await listFiles(relayData);
      expect(files).toContain("relay.db");
      expect(files.some((file) => file.endsWith(".structure"))).toBe(true);
      expect(files.some((file) => file.endsWith(".content"))).toBe(true);
      expect(await scan()).toEqual([]);
      // The same needles do find the text and the keys where they are.
      expect(findNeedles(await readFile(join(a.home, "facta.db")), needleVariants(MARK))).not.toEqual([]);
      for (const secret of keys) {
        const keyFiles = await Promise.all([a, b].map(({ home }) => readFile(join(home, "keys/device.json"))));
        expect(keyFiles.some((file) => findNeedles(file, byteVariants(secret)).length > 0)).toBe(true);
      }
    });

    expect(existsSync(world.decoyLog), "a Facta process ran a service manager").toBe(false);
  });
});
