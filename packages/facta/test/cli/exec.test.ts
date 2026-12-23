import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { cmdCommandLine, exec } from "../../src/cli/exec.ts";
import { isAlive, waitUntil } from "../helpers/process.ts";
import { useTempDirs } from "../support/temp-dir.ts";

const node = process.execPath;
const script = (code: string): string[] => ["-e", code];

describe("exec", () => {
  const tempDir = useTempDirs();

  it("captures the exit code, stdout and stderr", async () => {
    const result = await exec(node, script("process.stdout.write('out'); process.stderr.write('err'); process.exitCode = 3"));
    expect(result).toEqual({ code: 3, stdout: "out", stderr: "err" });
  });

  it("passes arguments through without a shell", async () => {
    const args = ["a b", "$HOME", "x;y", "'q'"];
    const result = await exec(node, ["-e", "process.stdout.write(JSON.stringify(process.argv.slice(1)))", ...args]);
    expect(JSON.parse(result.stdout)).toEqual(args);
  });

  it("gives the child no input to wait for", async () => {
    const result = await exec(node, script("process.stdin.on('end', () => process.stdout.write('eof')).resume()"), { timeoutMs: 10_000 });
    expect(result).toEqual({ code: 0, stdout: "eof", stderr: "" });
  });

  it("resolves with a null code when the program does not exist", async () => {
    const result = await exec(join(await tempDir(), "no-such-program"), []);
    expect(result.code).toBeNull();
    expect(result.stderr).toContain("ENOENT");
  });

  it("kills a child that outlives the timeout and resolves with a null code", async () => {
    const pidFile = join(await tempDir(), "pid");
    const code = `require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000)`;
    const result = await exec(node, script(code), { timeoutMs: 2_000 });
    expect(result.code).toBeNull();
    expect(result.stderr).toContain("timed out");
    const pid = Number(await readFile(pidFile, "utf8"));
    expect(await waitUntil(() => !isAlive(pid), 10_000)).toBe(true);
  }, 20_000);

  it("does not wait for a grandchild that keeps the output pipes open", async () => {
    const pidFile = join(await tempDir(), "pid");
    const code = `const c = require("node:child_process").spawn(process.execPath, ["-e", "setTimeout(() => {}, 20000)"], { stdio: ["ignore", "inherit", "inherit"], detached: true });
      require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(c.pid)); c.unref(); process.stdout.write("done")`;
    const started = Date.now();
    const result = await exec(node, script(code), { timeoutMs: 15_000 });
    process.kill(Number(await readFile(pidFile, "utf8")));
    expect(result).toEqual({ code: 0, stdout: "done", stderr: "" });
    expect(Date.now() - started).toBeLessThan(10_000);
  }, 25_000);

  it("keeps only the first megabyte of each stream", async () => {
    const result = await exec(node, script("process.stdout.write('x'.repeat(3 * 1024 * 1024))"));
    expect(result.code).toBe(0);
    expect(result.stdout.length).toBe(1024 * 1024);
  });

  it.runIf(process.platform === "win32")("runs a .cmd file in a directory with spaces", async () => {
    const dir = join(await tempDir(), "with space & more");
    await mkdir(dir);
    const cmd = join(dir, "tool.cmd");
    await writeFile(join(dir, "args.cjs"), "process.stdout.write(JSON.stringify(process.argv.slice(2)))");
    await writeFile(cmd, `@echo off\r\n"${node}" "%~dp0args.cjs" %*\r\n`);
    const args = ["a b", "x&y|z", "C:\\dir\\", "--", ""];
    const result = await exec(cmd, args);
    expect(result.stderr).toBe("");
    expect(JSON.parse(result.stdout)).toEqual(args);
  });

  it.runIf(process.platform === "win32")("does not run a .cmd file when an argument cannot be passed safely", async () => {
    const dir = await tempDir();
    const cmd = join(dir, "tool.cmd");
    await writeFile(cmd, "@echo off\r\necho ran\r\n");
    await chmod(cmd, 0o700);
    const result = await exec(cmd, ["100%"]);
    expect(result).toMatchObject({ code: null, stdout: "" });
  });
});

describe.runIf(process.platform === "win32")("exec timeout through cmd.exe", () => {
  const tempDir = useTempDirs();

  it("also ends what the .cmd file started", async () => {
    const dir = await tempDir();
    const cmd = join(dir, "tool.cmd");
    const pidFile = join(dir, "pid");
    await writeFile(join(dir, "hang.cjs"), `require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000)`);
    await writeFile(cmd, `@echo off\r\n"${node}" "%~dp0hang.cjs"\r\n`);
    expect((await exec(cmd, [], { timeoutMs: 3_000 })).code).toBeNull();
    const pid = Number(await readFile(pidFile, "utf8"));
    expect(await waitUntil(() => !isAlive(pid), 10_000)).toBe(true);
  }, 25_000);
});

describe("cmdCommandLine", () => {
  it("quotes the program and every argument, then wraps the line once more for /s", () => {
    expect(cmdCommandLine("C:\\Program Files\\npm\\claude.cmd", ["mcp", "a b", "x&y"])).toBe(
      '""C:\\Program Files\\npm\\claude.cmd" "mcp" "a b" "x&y""',
    );
  });

  it("doubles trailing backslashes so they do not swallow the closing quote", () => {
    expect(cmdCommandLine("c.cmd", ["C:\\dir\\"])).toBe('""c.cmd" "C:\\dir\\\\""');
  });

  it.each(['say "hi"', "100%", "a^b", "wow!", "line\nbreak", "line\rbreak"])("refuses the argument %j", (argument) => {
    expect(cmdCommandLine("c.cmd", [argument])).toBeNull();
    expect(cmdCommandLine(argument, [])).toBeNull();
  });
});
