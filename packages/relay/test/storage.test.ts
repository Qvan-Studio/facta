import { lstat, mkdir, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";
import { blobPath, openBlobFiles } from "../src/storage/blob-files.ts";
import { openDriver } from "../src/storage/driver.ts";
import { groupId, opId, signRequest } from "./helpers/signer.ts";
import { createGroup, startTestRelay, tempDir } from "./helpers/test-relay.ts";

async function database() {
  const relay = await startTestRelay();
  const group = await createGroup(relay);
  await relay.relay.close();
  const db = new DatabaseSync(join(relay.dataDir, "relay.db"));
  db.exec("PRAGMA recursive_triggers = ON");
  return { relay, group, db };
}

describe("database guards", () => {
  it.each(["UPDATE headers SET hlc = 'x'", "DELETE FROM headers"])("refuses %s: headers are append-only", async (sql) => {
    const { db } = await database();
    try {
      expect(() => db.exec(sql)).toThrow(/append-only/);
    } finally {
      db.close();
    }
  });

  it("refuses to replace a header row through the relay's own connection", async () => {
    const { relay, db } = await database();
    db.close();
    const driver = openDriver(join(relay.dataDir, "relay.db"));
    try {
      expect(() =>
        driver.exec("INSERT OR REPLACE INTO headers SELECT * FROM headers LIMIT 1"),
      ).toThrow(/append-only/);
    } finally {
      driver.close();
    }
  });

  it("never lets a structure part be gone or removed", async () => {
    const { group, db } = await database();
    const row = `'${group.id}', '${opId(1)}', 'structure'`;
    try {
      db.exec(`INSERT INTO bodies VALUES (${row}, 'present', 'h', 1)`);
      expect(() => db.exec("UPDATE bodies SET state = 'gone'")).toThrow(/kept forever/);
      expect(() => db.exec("DELETE FROM bodies")).toThrow(/kept forever/);
      expect(() => db.exec(`INSERT INTO bodies VALUES ('${group.id}', '${opId(2)}', 'structure', 'gone', 'h', 0)`)).toThrow(
        /kept forever/,
      );
    } finally {
      db.close();
    }
  });

  it("needs SQLite 3.37 or newer for STRICT tables", () => {
    const db = new DatabaseSync(":memory:");
    const { v } = db.prepare("SELECT sqlite_version() AS v").get() as { v: string };
    db.close();
    const [major = 0, minor = 0] = v.split(".").map(Number);
    expect(major * 1000 + minor).toBeGreaterThanOrEqual(3037);
  });
});

describe("the nonce purge", () => {
  it("runs every minute and keeps a nonce for as long as its timestamp is acceptable", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      const relay = await startTestRelay();
      const group = await createGroup(relay);
      const path = `${group.path}/headers/query`;
      const body = Buffer.from('{"since":{}}');
      const headers = signRequest(group.device, { method: "POST", path, body, timestamp: relay.now() });
      const post = () => relay.raw({ method: "POST", path, headers, body });
      const nonces = (): number => {
        const db = new DatabaseSync(join(relay.dataDir, "relay.db"));
        try {
          return (db.prepare("SELECT count(*) AS n FROM nonces").get() as { n: number }).n;
        } finally {
          db.close();
        }
      };
      expect((await post()).status).toBe(200);
      relay.advance(300_000); // the last instant the timestamp is still accepted
      vi.advanceTimersByTime(60_000);
      expect((await post()).status).toBe(401);
      expect(nonces()).toBe(2); // this request's and the group creation's
      relay.advance(2_000);
      vi.advanceTimersByTime(60_000);
      expect(nonces()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("the data directory", () => {
  // A bad argument makes the write fail after the file was created, as a full disk does.
  it("keeps no temporary file when a body cannot be written", async () => {
    const dir = await tempDir();
    const blobs = await openBlobFiles(dir);
    await expect(blobs.writeTemp(null as unknown as Uint8Array)).rejects.toThrow();
    expect(await readdir(join(dir, "tmp"))).toEqual([]);
  });

  it.runIf(process.platform !== "win32")("is private: directories 0700, files 0600", async () => {
    const dir = join(await tempDir(), "data");
    const relay = await startTestRelay({}, dir);
    await createGroup(relay);
    const mode = async (path: string) => (await lstat(path)).mode & 0o777;
    for (const sub of ["", "blobs", "tmp"]) expect(await mode(join(dir, sub)), sub).toBe(0o700);
    for (const name of await readdir(dir)) {
      if (name.startsWith("relay.db")) expect(await mode(join(dir, name)), name).toBe(0o600);
    }
  });

  it("gives group ids that differ only in case directories that stay apart on any file system", () => {
    const lower = groupId(0).replace("AAAA", "aaaa");
    const upper = lower.replace("aaaa", "AAAA");
    const paths = [lower, upper].map((id) => blobPath("/data", id, opId(1), "content").toLowerCase());
    expect(paths[0]).not.toBe(paths[1]);
  });

  it("empties its own temp files at startup and leaves anything else alone", async () => {
    const dir = await tempDir();
    await mkdir(join(dir, "tmp"), { recursive: true });
    await writeFile(join(dir, "tmp", "blob-0123456789abcdef0123456789abcdef.tmp"), "x");
    await writeFile(join(dir, "tmp", "keep-me.txt"), "x");
    await startTestRelay({}, dir);
    expect(await readdir(join(dir, "tmp"))).toEqual(["keep-me.txt"]);
  });

  it("refuses a database written by a newer schema", async () => {
    const { relay, db } = await database();
    db.exec("INSERT INTO schema_version (version) VALUES (99)");
    db.close();
    await expect(startTestRelay({}, relay.dataDir)).rejects.toThrow(/newer/);
  });
});
