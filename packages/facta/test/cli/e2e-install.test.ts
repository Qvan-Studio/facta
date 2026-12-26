import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

/* What the install end-to-end test (test/e2e/install.mjs) checks before it changes anything. */

const E2E = join(dirname(fileURLToPath(import.meta.url)), "../e2e");
const load = async <T>(file: string): Promise<T> => (await import(pathToFileURL(join(E2E, file)).href)) as T;

interface Preflight {
  assertUsableHome(home: string, realHome?: string): void;
  findTarballs(dir: string): string[];
}
interface Env {
  childEnv(home: string, pathDirs: string[], base?: NodeJS.ProcessEnv): NodeJS.ProcessEnv;
  findOnPath(name: string, env: NodeJS.ProcessEnv): string | null;
  nodeOptionsRequire(file: string): string;
}

let scratch: string;
beforeEach(async () => {
  scratch = await mkdtemp(join(tmpdir(), "f-e2e-"));
});
afterEach(async () => {
  await rm(scratch, { recursive: true, force: true });
});

const make = async (...files: string[]): Promise<void> => {
  for (const file of files) {
    await mkdir(dirname(join(scratch, file)), { recursive: true });
    await writeFile(join(scratch, file), "");
  }
};

describe("the home the install E2E may use", () => {
  it("is a missing or empty directory, or one holding only a cached model", async () => {
    const { assertUsableHome } = await load<Preflight>("preflight.mjs");
    expect(() => assertUsableHome(join(scratch, "new"))).not.toThrow();
    expect(() => assertUsableHome(scratch)).not.toThrow();
    await make(".facta/models/rev/model.onnx");
    expect(() => assertUsableHome(scratch)).not.toThrow();
  });

  it.each([".claude.json", ".claude/settings.json", ".codex/config.toml", ".facta/token", "notes.txt"])(
    "is never one that already holds %s",
    async (file) => {
      const { assertUsableHome } = await load<Preflight>("preflight.mjs");
      await make(file);
      expect(() => assertUsableHome(scratch)).toThrow(/not empty/);
    },
  );

  it("is never the real home or a directory above it", async () => {
    const { assertUsableHome } = await load<Preflight>("preflight.mjs");
    expect(() => assertUsableHome(homedir())).toThrow(/real home/);
    expect(() => assertUsableHome(dirname(homedir()))).toThrow(/real home/);
    expect(() => assertUsableHome(scratch, join(scratch, "user"))).toThrow(/real home/);
  });

  it.runIf(process.platform !== "win32")("is short enough for the daemon's Unix socket", async () => {
    const { assertUsableHome } = await load<Preflight>("preflight.mjs");
    expect(() => assertUsableHome(join(scratch, "x".repeat(100)))).toThrow(/socket/);
  });
});

describe("the tarballs the install E2E installs", () => {
  const facta = "qvan-studio-facta-0.1.0.tgz";
  const protocol = "qvan-studio-facta-protocol-0.0.0.tgz";
  const relay = "qvan-studio-facta-relay-0.0.0.tgz";

  it("are the Facta package, its protocol and its relay, one of each", async () => {
    const { findTarballs } = await load<Preflight>("preflight.mjs");
    await make(facta, protocol, relay, "other.txt");
    expect(findTarballs(scratch)).toEqual([join(scratch, facta), join(scratch, protocol), join(scratch, relay)]);
  });

  it.each([[[facta, relay]], [[protocol, relay]], [[facta, protocol]], [[facta, protocol, relay, "qvan-studio-facta-0.0.9.tgz"]]])("are refused as %j", async (files) => {
    const { findTarballs } = await load<Preflight>("preflight.mjs");
    await make(...files);
    expect(() => findTarballs(scratch)).toThrow(/exactly one/);
  });
});

describe("the environment of the install E2E's processes", () => {
  it("moves into the temporary home and drops what points at the developer's setup", async () => {
    const { childEnv } = await load<Env>("env.mjs");
    const env = childEnv(scratch, ["/fake-bin"], {
      HOME: "/Users/alex",
      USERPROFILE: "/Users/alex",
      CLAUDE_CONFIG_DIR: "/Users/alex/.claude",
      CODEX_HOME: "/Users/alex/.codex",
      XDG_CONFIG_HOME: "/Users/alex/.config",
      FACTA_HOME: "/Users/alex/.facta",
      FACTA_DEBUG: "1",
      NODE_OPTIONS: "--inspect",
      NETGUARD_LOG: "/x",
      npm_config_userconfig: "/Users/alex/.npmrc",
      npm_config_registry: "https://registry.example",
      Path: "/usr/bin",
      LANG: "C",
    });
    expect(env).toEqual({
      HOME: scratch,
      USERPROFILE: scratch,
      PATH: `/fake-bin${delimiter}/usr/bin`,
      FAKE_CLAUDE_LOG: join(scratch, "fake-claude.log"),
      npm_config_cache: join(scratch, "npm-cache"),
      npm_config_update_notifier: "false",
      npm_config_registry: "https://registry.example",
      LANG: "C",
    });
  });

  it("finds a program in the first PATH directory that has it", async () => {
    const { findOnPath } = await load<Env>("env.mjs");
    const name = process.platform === "win32" ? "claude.cmd" : "claude";
    await make(`first/${name}`, `second/${name}`);
    const env = { PATH: [join(scratch, "none"), join(scratch, "first"), join(scratch, "second")].join(delimiter) };
    expect(findOnPath("claude", env)).toBe(join(scratch, "first", name));
    expect(findOnPath("codex", env)).toBeNull();
  });

  it("writes NODE_OPTIONS paths with forward slashes, quoted, and refuses a quote", async () => {
    const { nodeOptionsRequire } = await load<Env>("env.mjs");
    expect(nodeOptionsRequire("C:\\Users\\Alex Kim\\netguard.cjs")).toBe('--require "C:/Users/Alex Kim/netguard.cjs"');
    expect(() => nodeOptionsRequire('/a"b')).toThrow(/quote/);
  });
});

interface NpmLog {
  withNpmLog<T>(program: string, env: NodeJS.ProcessEnv, work: () => Promise<T>, write: (text: string) => void): Promise<T>;
}

describe("npm's own log after a failed npm or npx call of the install E2E", () => {
  const failure = new Error("exited 1");
  const fail = (): Promise<never> => Promise.reject(failure);

  async function said(program: string, env: NodeJS.ProcessEnv): Promise<string> {
    const { withNpmLog } = await load<NpmLog>("npm-log.mjs");
    let output = "";
    await expect(withNpmLog(program, env, fail, (text) => void (output += text))).rejects.toBe(failure);
    return output;
  }

  async function writeLogs(): Promise<NodeJS.ProcessEnv> {
    const logs = join(scratch, "npm-cache", "_logs");
    await mkdir(logs, { recursive: true });
    const lines = Array.from({ length: 100 }, (_, i) => `line ${i + 1}`).join("\n");
    await writeFile(join(logs, "b-debug-0.log"), "the older log\n");
    await utimes(join(logs, "b-debug-0.log"), new Date(1000), new Date(1000));
    await writeFile(join(logs, "a-debug-0.log"), `${lines}\n`);
    return { npm_config_cache: join(scratch, "npm-cache") };
  }

  it.each(["npm", "npx", "/made-up/bin/npx.cmd"])("prints the last 40 lines of the newest one for %s", async (program) => {
    const output = await said(program, await writeLogs());
    expect(output).toContain("line 61\n");
    expect(output).toContain("line 100\n");
    expect(output).not.toContain("line 60\n");
    expect(output).not.toContain("the older log");
  });

  it("prints nothing for another program", async () => {
    expect(await said("git", await writeLogs())).toBe("");
  });

  it("keeps the call's own error when there is no log", async () => {
    expect(await said("npx", { npm_config_cache: join(scratch, "none") })).toMatch(/no npm log/);
    expect(await said("npx", {})).toMatch(/no npm log/);
  });

  it("returns what a call that succeeds returns", async () => {
    const { withNpmLog } = await load<NpmLog>("npm-log.mjs");
    const write = (): never => assert.fail("printed for a call that succeeded");
    expect(await withNpmLog("npx", {}, () => Promise.resolve(7), write)).toBe(7);
  });
});

interface Assertions {
  checkNoGpuLibraries(home: string): void;
}

describe("the GPU libraries the install E2E looks for", () => {
  const CACHE = "npm-cache/_npx/1a2b/node_modules/onnxruntime-node/bin/napi-v6/linux/x64";
  const NESTED = ".facta/versions/0.1.0/node_modules/@qvan-studio/facta/node_modules/onnxruntime-node/bin/napi-v6/linux/x64";
  const cpu = [`${CACHE}/libonnxruntime.so.1`, `${NESTED}/libonnxruntime.so.1`];

  it("passes with the CPU library only", async () => {
    const { checkNoGpuLibraries } = await load<Assertions>("assert-install.mjs");
    await make(...cpu);
    expect(() => checkNoGpuLibraries(scratch)).not.toThrow();
  });

  it.each([CACHE, NESTED])("fails on one in %s", async (dir) => {
    const { checkNoGpuLibraries } = await load<Assertions>("assert-install.mjs");
    await make(...cpu, `${dir}/libonnxruntime_providers_cuda.so`);
    expect(() => checkNoGpuLibraries(scratch)).toThrow(/libonnxruntime_providers_cuda/);
  });

  it("fails when it finds no onnxruntime-node to look in", async () => {
    const { checkNoGpuLibraries } = await load<Assertions>("assert-install.mjs");
    await make("npm-cache/_npx/1a2b/package.json", cpu[1] as string);
    expect(() => checkNoGpuLibraries(scratch)).toThrow(/no onnxruntime-node/);
  });
});

interface Run {
  cmdCommandLine(words: string[]): string;
  run(program: string, args: string[], opts?: { input?: string; timeoutMs?: number; quiet?: boolean }): Promise<{ code: number | null; pid: number; stdout: string }>;
}

describe("running a program in the install E2E", () => {
  it("quotes every word of a .cmd call, and refuses what cmd.exe would read", async () => {
    const { cmdCommandLine } = await load<Run>("run.mjs");
    expect(cmdCommandLine(["C:\\Program Files\\nodejs\\npx.cmd", "--yes"])).toBe('""C:\\Program Files\\nodejs\\npx.cmd" "--yes""');
    for (const word of ['a"b', "a%PATH%", "a^b", "a!b", "a\nb"]) expect(() => cmdCommandLine([word])).toThrow(/cmd/);
  });

  it("passes the input, returns the output and the pid, and ends a program that takes too long", async () => {
    const { run } = await load<Run>("run.mjs");
    const echo = await run(process.execPath, ["-e", "process.stdin.pipe(process.stdout)"], { input: "hello", quiet: true });
    expect(echo).toMatchObject({ code: 0, stdout: "hello" });
    expect(echo.pid).toBeGreaterThan(0);
    await expect(run(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { timeoutMs: 200, quiet: true })).rejects.toThrow(/timed out/);
  });
});
