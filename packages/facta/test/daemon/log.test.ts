import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createLogger } from "../../src/daemon/log.ts";
import { useTempDirs } from "../support/temp-dir.ts";

describe("createLogger", () => {
  const makeDir = useTempDirs();

  async function lines(file: string): Promise<Record<string, unknown>[]> {
    return (await readFile(file, "utf8")).trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
  }

  it("writes JSON lines with ts, level, msg and fields, mode 0600", async () => {
    const file = join(await makeDir(), "logs", "daemon.log");
    const log = createLogger({ file, level: "info" });
    log.info("started", { port: 5, ok: true, none: null });
    const [line] = await lines(file);
    expect(line).toMatchObject({ level: "info", msg: "started", port: 5, ok: true, none: null });
    expect(new Date(String(line?.ts)).toISOString()).toBe(line?.ts);
    if (process.platform !== "win32") expect((await stat(file)).mode & 0o777).toBe(0o600);
  });

  it("replaces sensitive fields by {omitted,length} and never writes the text", async () => {
    const file = join(await makeDir(), "daemon.log");
    const log = createLogger({ file, level: "debug" });
    const text = "Use pnpm in this repo";
    for (const key of ["prompt", "text", "content", "memory", "query", "transcript", "body", "token", "url", "seed"]) {
      log.info("x", { [key]: text });
    }
    const raw = await readFile(file, "utf8");
    expect(raw).not.toContain("pnpm");
    expect(raw.match(/\{"omitted":true,"length":21\}/g)).toHaveLength(10);
    expect((await lines(file))[0]).toMatchObject({ prompt: { omitted: true, length: 21 } });
  });

  it("also guards field names case-insensitively and in child loggers at every level", async () => {
    const file = join(await makeDir(), "daemon.log");
    const log = createLogger({ file, level: "debug" }).child({ Token: "secret-value", conn: 1 });
    log.debug("a", { Query: "abc" });
    log.error("b");
    const raw = await readFile(file, "utf8");
    expect(raw).not.toContain("secret-value");
    expect(raw).not.toContain("abc");
    expect((await lines(file))[1]).toMatchObject({ level: "error", conn: 1, Token: { omitted: true, length: 12 } });
  });

  it("drops lines below the configured level", async () => {
    const file = join(await makeDir(), "daemon.log");
    const log = createLogger({ file, level: "warn" });
    log.debug("d");
    log.info("i");
    log.warn("w");
    expect((await lines(file)).map((l) => l.msg)).toEqual(["w"]);
  });

  it("rotates before a write would pass the limit, keeping the newest files", async () => {
    const dir = await makeDir();
    const file = join(dir, "daemon.log");
    const log = createLogger({ file, level: "info", rotateBytes: 200, keep: 2 });
    for (let i = 0; i < 12; i++) log.info("line", { i });
    const names = (await readdir(dir)).sort();
    expect(names).toEqual(["daemon.log", "daemon.log.1", "daemon.log.2"]);
    for (const name of names) expect((await stat(join(dir, name))).size).toBeLessThanOrEqual(200);
    const newest = (await lines(file)).at(-1);
    expect(newest?.i).toBe(11);
    const older = (await lines(join(dir, "daemon.log.1"))).at(-1);
    expect(Number(older?.i)).toBeLessThan(11);
  });

  it("never throws when the file cannot be written", async () => {
    const dir = await makeDir();
    const log = createLogger({ file: join(dir, "missing-parent-is-created", "daemon.log"), level: "info" });
    expect(() => log.info("ok")).not.toThrow();
    const bad = createLogger({ file: dir, level: "info" }); // a directory: appendFile fails
    expect(() => bad.info("x")).not.toThrow();
  });
});
