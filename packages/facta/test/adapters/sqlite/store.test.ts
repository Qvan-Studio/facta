import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { createSqliteStore } from "../../../src/adapters/sqlite/index.ts";
import {
  deviceAdd,
  expire,
  forget,
  groupSetting,
  keyEpoch,
  pin,
  remember,
  resetOpBuilders,
  revise,
  supersede,
  testDeviceId,
  touch,
  trim,
} from "../../support/ops.ts";
import { useTempDirs } from "../../support/temp-dir.ts";

describe("createSqliteStore", () => {
  const tempDir = useTempDirs();
  beforeEach(resetOpBuilders);

  it("reads back every op type exactly as it was appended, and keeps them across a reopen", async () => {
    const path = join(await tempDir(), "facta.db");
    const r = remember({ text: "Use pnpm here", tags: ["tooling"], origin: { agent: "test-agent" } });
    const ops = [
      r,
      revise(r.opId),
      supersede(r.opId, remember().opId),
      forget(r.opId, [r.opId]),
      pin(r.opId, true),
      touch(r.opId, "used"),
      expire(r.opId, 5000),
      trim(r.opId),
      groupSetting("trim"),
      deviceAdd(testDeviceId("dev-b"), { signer: testDeviceId("dev-c") }),
      keyEpoch([testDeviceId("dev-a")]),
    ];
    const first = await createSqliteStore({ path });
    await first.transact((tx) => ops.forEach((op) => tx.ops.append(op)));
    await first.close();

    const second = await createSqliteStore({ path });
    try {
      const stored = (await second.ops.since({}, 100)).ops;
      expect(stored).toHaveLength(ops.length);
      for (const op of ops) expect(stored).toContainEqual(op);
    } finally {
      await second.close();
    }
  });

  it("stamps received_at from the injected clock", async () => {
    const path = join(await tempDir(), "facta.db");
    const store = await createSqliteStore({ path, now: () => 1_234_567 });
    try {
      await store.transact((tx) => tx.ops.append(remember()));
    } finally {
      await store.close();
    }
    const raw = new DatabaseSync(path, { readOnly: true });
    try {
      expect(raw.prepare("SELECT received_at AS t FROM ops").get()).toEqual({ t: 1_234_567 });
    } finally {
      raw.close();
    }
  });

  it("reports no dropped content for a group op even after dropBody names it", async () => {
    const store = await createSqliteStore({ path: join(await tempDir(), "facta.db") });
    try {
      const g = groupSetting("trim");
      await store.transact((tx) => tx.ops.append(g));
      await store.transact((tx) => tx.ops.dropBody(g.opId));
      expect((await store.ops.header(g.opId))?.contentDropped).toBe(false);
    } finally {
      await store.close();
    }
  });

  it("rejects transact after close, and close twice is fine", async () => {
    const store = await createSqliteStore({ path: join(await tempDir(), "facta.db") });
    await store.close();
    await expect(store.transact(() => 1)).rejects.toThrow("closed");
    await expect(store.close()).resolves.toBeUndefined();
  });

  it("refuses a file written by a newer Facta", async () => {
    const path = join(await tempDir(), "facta.db");
    const first = await createSqliteStore({ path });
    await first.close();
    const raw = new DatabaseSync(path);
    raw.exec("INSERT INTO schema_migrations (version, name, applied_at) VALUES (99, 'future', 0)");
    raw.close();

    await expect(createSqliteStore({ path })).rejects.toThrow(/npx --ignore-scripts @qvan-studio\/facta upgrade/);
  });
});
