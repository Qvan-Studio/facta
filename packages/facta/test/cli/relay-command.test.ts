import { spawn, type ChildProcess } from "node:child_process";
import { access, mkdtemp, rm } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const MAIN = join(dirname(fileURLToPath(import.meta.url)), "../../src/cli/main.ts");
const WAIT_MS = 15_000;
const UNKNOWN_GROUP = "AQEBAQEBAQEBAQEBAQEBAQ"; // made up

/** The real entry point run by Node; facta-source makes it load workspace sources, not dist. */
describe("facta relay (process level)", { timeout: 30_000 }, () => {
  const children: ChildProcess[] = [];
  const homes: string[] = [];
  afterEach(async () => {
    for (const child of children.splice(0)) child.kill("SIGKILL");
    await Promise.all(homes.splice(0).map((home) => rm(home, { recursive: true, force: true, maxRetries: 5 })));
  });

  async function run(args: string[]) {
    const home = await mkdtemp(join(tmpdir(), "f-"));
    homes.push(home);
    const env = { ...process.env, FACTA_HOME: home, FACTA_RELAY_DATA_DIR: "" };
    const child = spawn(process.execPath, ["--conditions=facta-source", MAIN, "relay", ...args], {
      env,
      cwd: home,
      stdio: ["ignore", "pipe", "pipe"],
    });
    children.push(child);
    const out = { stdout: "", stderr: "" };
    child.stdout?.on("data", (chunk: Buffer) => void (out.stdout += chunk.toString()));
    child.stderr?.on("data", (chunk: Buffer) => void (out.stderr += chunk.toString()));
    const exited = new Promise<number | null>((done) => child.once("close", (code) => done(code)));
    return { child, out, exited, home };
  }

  async function listening(out: { stdout: string; stderr: string }): Promise<number> {
    const deadline = Date.now() + WAIT_MS;
    while (Date.now() < deadline) {
      const match = /^facta relay listening on http:\/\/127\.0\.0\.1:(\d+)$/m.exec(out.stdout);
      if (match !== null) return Number(match[1]);
      await new Promise((done) => setTimeout(done, 25));
    }
    throw new Error(`the relay never listened: ${out.stderr}`);
  }

  const post = (port: number, path: string): Promise<number> =>
    new Promise((resolve, reject) => {
      const req = request({ host: "127.0.0.1", port, method: "POST", path, agent: false }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      req.on("error", reject);
      req.end();
    });

  it("serves from FACTA_HOME/relay, refuses an unsigned query with 401, and exits 0 on SIGTERM", async () => {
    const { child, out, exited, home } = await run(["--port", "0"]);
    const port = await listening(out);
    expect(await post(port, `/v1/groups/${UNKNOWN_GROUP}/headers/query`)).toBe(401);
    await access(join(home, "relay", "relay.db"));
    child.kill("SIGTERM");
    const code = await exited;
    if (process.platform !== "win32") expect(code).toBe(0); // Windows has no SIGTERM to handle
  });

  it("exits 2 for an unknown flag", async () => {
    const { out, exited } = await run(["--nope"]);
    expect(await exited).toBe(2);
    expect(out.stderr).toContain("--nope");
    expect(out.stdout).toBe("");
  });
});
