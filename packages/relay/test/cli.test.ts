import { spawn, type ChildProcess } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { groupId } from "./helpers/signer.ts";
import { rawRequest, tempDir } from "./helpers/test-relay.ts";

const BIN = join(dirname(fileURLToPath(import.meta.url)), "../src/bin.ts");
const children: ChildProcess[] = [];
afterEach(() => {
  for (const child of children.splice(0)) child.kill("SIGKILL");
});

/** The real bin run by Node, which strips the types; facta-source makes it load sources, not dist. */
function run(args: string[], env: Record<string, string> = {}) {
  const child = spawn(process.execPath, ["--conditions=facta-source", BIN, ...args], {
    env: { ...process.env, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  children.push(child);
  const out = { stdout: "", stderr: "" };
  child.stdout?.on("data", (chunk: Buffer) => void (out.stdout += chunk.toString()));
  child.stderr?.on("data", (chunk: Buffer) => void (out.stderr += chunk.toString()));
  const exited = new Promise<number | null>((done) => child.once("close", (code) => done(code)));
  return { child, out, exited };
}

async function listening(out: { stdout: string; stderr: string }): Promise<number> {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const match = /^facta relay listening on http:\/\/127\.0\.0\.1:(\d+)$/m.exec(out.stdout);
    if (match !== null) return Number(match[1]);
    await new Promise((done) => setTimeout(done, 25));
  }
  throw new Error(`the relay never listened: ${out.stderr}`);
}

describe("facta-relay", { timeout: 30_000 }, () => {
  it.each(["SIGTERM", "SIGINT"] as const)("prints one listening line, serves, and exits 0 on %s", async (signal) => {
    const { child, out, exited } = run(["--port", "0", "--data-dir", await tempDir()]);
    const port = await listening(out);
    const reply = await rawRequest(port, { method: "POST", path: `/v1/groups/${groupId(1)}/headers/query` });
    expect(reply.status).toBe(401);
    child.kill(signal);
    const code = await exited;
    if (process.platform !== "win32") expect(code).toBe(0);
    expect(out.stdout.match(/listening/g)).toHaveLength(1);
  });

  it("exits 2 and says why for an invalid configuration", async () => {
    const { out, exited } = run(["--port", "nope"]);
    expect(await exited).toBe(2);
    expect(out.stderr).toContain("--port");
    expect(out.stdout).toBe("");
  });

  it("exits 1 when it cannot start", async () => {
    const first = run(["--port", "0", "--data-dir", await tempDir()]);
    const port = await listening(first.out);
    const second = run(["--port", String(port), "--data-dir", await tempDir()]);
    expect(await second.exited).toBe(1);
    expect(second.out.stderr).toContain("facta relay:");
    expect(second.out.stdout).toBe("");
  });
});
