import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { detachDaemon } from "../../src/cli/commands/daemon.ts";
import { isAlive, waitUntil } from "../helpers/process.ts";

/** Stands in for the daemon: reports its pid (renamed into place, so never read half written) and exits. */
const EXITS_AT_ONCE = `const fs = require("node:fs");
fs.writeFileSync(__filename + ".tmp", String(process.pid));
fs.renameSync(__filename + ".tmp", __filename + ".pid");
`;

async function waitUntilGone(pidFile: string): Promise<void> {
  const pid = await vi.waitFor(async () => Number(await readFile(pidFile, "utf8")), { timeout: 10_000 });
  expect(await waitUntil(() => !isAlive(pid), 10_000)).toBe(true);
}

describe("detachDaemon", () => {
  let dir: string;
  let stderr: MockInstance<typeof process.stderr.write>;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "f-"));
    stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  });
  afterEach(async () => {
    stderr.mockRestore();
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  const written = (): string => stderr.mock.calls.map(([chunk]) => String(chunk)).join("");

  it("returns 1 and names the error code when the process cannot be created", async () => {
    expect(await detachDaemon(join(dir, "no-such-node"), "main.ts")).toBe(1);
    expect(written()).toBe("facta daemon: could not start the daemon (ENOENT)\n");
  });

  it("returns 1 and names the error code when spawn throws", async () => {
    expect(await detachDaemon("made-up\0node", "main.ts")).toBe(1);
    expect(written()).toBe("facta daemon: could not start the daemon (ERR_INVALID_ARG_VALUE)\n");
  });

  it("returns 0 once the process is created", async () => {
    const script = join(dir, "exit-at-once.cjs");
    await writeFile(script, EXITS_AT_ONCE);
    expect(await detachDaemon(process.execPath, script)).toBe(0);
    expect(written()).toBe("");
    await waitUntilGone(`${script}.pid`);
  }, 25_000);

  it("returns 1 without an entry point", async () => {
    expect(await detachDaemon(process.execPath, undefined)).toBe(1);
    expect(written()).toBe("facta daemon: cannot find the facta entry point\n");
  });
});
