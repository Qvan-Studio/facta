import { spawn } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { claudeCodeHookSupport, readClaudeMcp, registerClaudeMcp } from "../../src/cli/agents/claude-code.ts";
import { exec } from "../../src/cli/exec.ts";

/* The support code of the install end-to-end test (test/e2e), checked without an installed package. */

const E2E = join(dirname(fileURLToPath(import.meta.url)), "../e2e");
const NETGUARD = join(E2E, "netguard.cjs");
const FAKE_CLAUDE = join(E2E, "fake-bin", process.platform === "win32" ? "claude.cmd" : "claude");
/** A test starts a few Node processes; a loaded machine needs more than the default 5 s. */
const PROCESS_TEST_TIMEOUT_MS = 30_000;

let scratch: string;
beforeEach(async () => {
  scratch = await mkdtemp(join(tmpdir(), "f-e2e-"));
});
afterEach(async () => {
  await rm(scratch, { recursive: true, force: true });
});

interface Ran {
  code: number | null;
  stdout: string;
  stderr: string;
}

function run(program: string, args: string[], env: NodeJS.ProcessEnv): Promise<Ran> {
  return new Promise((resolve, reject) => {
    const child = spawn(program, args, { env, cwd: scratch, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => void (stdout += String(chunk)));
    child.stderr.on("data", (chunk) => void (stderr += String(chunk)));
    child.once("error", reject);
    child.once("close", (code) => resolve({ code, stdout, stderr }));
  });
}

const read = (path: string): Promise<string> => readFile(path, "utf8").catch(() => "");

/**
 * Runs `body` as an ES module in a Node process that preloads a copy of the guard through
 * NODE_OPTIONS. The copy sits in a directory with a space in its name, as a user's may.
 * `body` calls `attempt(name, fn)`; the result maps each name to the code of what `fn` threw, or "ok".
 */
async function guarded(body: string): Promise<{ results: Record<string, string>; blocked: string[]; loaded: string }> {
  const dir = join(scratch, "with space");
  await mkdir(dir, { recursive: true });
  const guard = join(dir, "netguard.cjs");
  await copyFile(NETGUARD, guard);
  const log = join(dir, "netguard.log");
  const script = join(dir, "probe.mjs");
  await writeFile(
    script,
    `import net from "node:net";
import tls from "node:tls";
import http from "node:http";
import dns from "node:dns";
import { lookup as promisedLookup } from "node:dns/promises";
import dgram from "node:dgram";
import { promisify } from "node:util";

const results = {};
const codeOf = (error) => (error?.code === "ENETGUARD" ? "ENETGUARD" : error?.cause ? codeOf(error.cause) : (error?.code ?? String(error)));
async function attempt(name, fn) {
  try {
    await fn();
    results[name] = "ok";
  } catch (error) {
    results[name] = codeOf(error);
  }
}
const connected = (socket, event = "connect") =>
  new Promise((resolve, reject) => {
    socket.once(event, () => {
      socket.destroy();
      resolve();
    });
    socket.once("error", reject);
  });
${body}
process.stdout.write(JSON.stringify(results));
process.exit(0);
`,
  );
  const { nodeOptionsRequire } = (await import(pathToFileURL(join(E2E, "env.mjs")).href)) as {
    nodeOptionsRequire(file: string): string;
  };
  const ran = await run(process.execPath, [script], { ...process.env, NODE_OPTIONS: nodeOptionsRequire(guard), NETGUARD_LOG: log });
  expect(ran.stderr).toBe("");
  expect(ran.code).toBe(0);
  return {
    results: JSON.parse(ran.stdout) as Record<string, string>,
    blocked: (await read(log)).split("\n").filter(Boolean),
    loaded: await read(`${log}.loaded`),
  };
}

// Reserved names and addresses (RFC 2606, RFC 5737, RFC 3849): a guard that failed would reach nobody.
const OUTBOUND = `
await attempt("fetch", () => fetch("https://fetch.invalid/secret-path?q=secret"));
await attempt("http", () => new Promise((resolve, reject) => http.get("http://192.0.2.1:9/", resolve).on("error", reject)));
await attempt("net.connect host", () => connected(net.connect(9, "host.invalid")));
await attempt("net.connect ip", () => connected(net.connect({ host: "192.0.2.2", port: 9 })));
await attempt("net.connect v6", () => connected(net.connect(9, "2001:db8::1")));
await attempt("net.connect numeric string port", () => connected(net.connect("9", "192.0.2.3")));
await attempt("Socket.connect", () => connected(new net.Socket().connect(9, "192.0.2.4")));
await attempt("tls.connect", () => connected(tls.connect(443, "tls.invalid"), "secureConnect"));
await attempt("dns.lookup", () => new Promise((resolve, reject) => dns.lookup("lookup.invalid", (error) => (error ? reject(error) : resolve()))));
await attempt("dns.lookup promisified", () => promisify(dns.lookup)("promisified.invalid"));
await attempt("dns.promises.lookup", () => dns.promises.lookup("promises.invalid"));
await attempt("dns/promises named import", () => promisedLookup("named.invalid"));
await attempt("dgram send", () => new Promise((resolve, reject) => dgram.createSocket("udp4").send("x", 9, "192.0.2.5", (error) => (error ? reject(error) : resolve()))));
await attempt("dgram send offset", () => new Promise((resolve, reject) => dgram.createSocket("udp4").send(Buffer.from("x"), 0, 1, 9, "192.0.2.6", (error) => (error ? reject(error) : resolve()))));
await attempt("dgram connect", () => new Promise((resolve, reject) => dgram.createSocket("udp4").connect(9, "192.0.2.7", (error) => (error ? reject(error) : resolve()))));
`;

describe("netguard.cjs", () => {
  it(
    "throws and logs every outbound attempt, without the URL's path or the payload",
    async () => {
      const { results, blocked } = await guarded(OUTBOUND);
      const names = Object.keys(results);
      expect(names).toHaveLength(15);
      expect(results).toEqual(Object.fromEntries(names.map((name) => [name, "ENETGUARD"])));
      for (const destination of [
        "fetch.invalid",
        "192.0.2.1",
        "host.invalid",
        "192.0.2.2",
        "2001:db8::1",
        "192.0.2.3",
        "192.0.2.4",
        "tls.invalid",
        "lookup.invalid",
        "promisified.invalid",
        "promises.invalid",
        "named.invalid",
        "192.0.2.5",
        "192.0.2.6",
        "192.0.2.7",
      ]) {
        expect(blocked.some((line) => line.includes(destination))).toBe(true);
      }
      expect(blocked.join("\n")).not.toContain("secret");
    },
    PROCESS_TEST_TIMEOUT_MS,
  );

  it(
    "lets loopback, Unix sockets and named pipes through, and logs that it loaded",
    async () => {
      const pipe = process.platform === "win32" ? `\\\\.\\pipe\\f-e2e-${process.pid}-netguard` : join(scratch, "s.sock");
      const { results, blocked, loaded } = await guarded(`
const listen = (server, ...args) => new Promise((resolve, reject) => server.listen(...args, resolve).once("error", reject));
const server = net.createServer((socket) => socket.end());
await listen(server, 0, "127.0.0.1");
const { port } = server.address();
const pipes = net.createServer((socket) => socket.end());
await listen(pipes, ${JSON.stringify(pipe)});
await attempt("127.0.0.1", () => connected(net.connect(port, "127.0.0.1")));
await attempt("localhost", () => connected(net.connect({ host: "localhost", port })));
await attempt("default host", () => connected(net.connect(port)));
await attempt("path", () => connected(net.connect(${JSON.stringify(pipe)})));
await attempt("path option", () => connected(net.connect({ path: ${JSON.stringify(pipe)} })));
await attempt("fetch loopback", () => fetch("http://127.0.0.1:1/").catch((error) => {
  if (error.cause?.code !== "ECONNREFUSED" && error.cause?.message !== "bad port") throw error;
}));
await attempt("::1", () => connected(net.connect(1, "::1")));
// Only 127.0.0.1 is configured on macOS, so this one may never connect: the guard's verdict comes first.
await attempt("127.x", () => {
  const socket = net.connect(1, "127.1.2.3").setTimeout(200, () => socket.destroy(Object.assign(new Error(), { code: "ETIMEDOUT" })));
  return connected(socket);
});
await attempt("dns.lookup localhost", () => dns.promises.lookup("localhost"));
// The guard must not change what a patched function returns.
await attempt("promisified lookup result", async () => {
  const found = await promisify(dns.lookup)("localhost");
  if (typeof found.address !== "string") throw new Error("not an { address, family } result");
});
await attempt("listen on all interfaces", async () => {
  const any = net.createServer();
  await listen(any, 0, "0.0.0.0");
  any.close();
});
await attempt("dgram loopback", () => new Promise((resolve, reject) => dgram.createSocket("udp4").send("x", 9, "127.0.0.1", (error) => (error ? reject(error) : resolve()))));
server.close();
pipes.close();
`);
      expect(blocked).toEqual([]);
      for (const name of ["127.0.0.1", "localhost", "default host", "path", "path option", "fetch loopback", "dns.lookup localhost", "promisified lookup result", "listen on all interfaces", "dgram loopback"]) {
        expect(results).toHaveProperty([name], "ok");
      }
      // Nothing listens there, or the machine has no IPv6: any failure but the guard's is fine.
      expect(results["::1"]).not.toBe("ENETGUARD");
      expect(results["127.x"]).not.toBe("ENETGUARD");
      expect(loaded).toMatch(/^loaded \d+ .*probe\.mjs/m);
    },
    PROCESS_TEST_TIMEOUT_MS,
  );
});

describe("the fake claude CLI", () => {
  const registration = ["mcp", "add", "--transport", "stdio", "--scope", "user", "facta", "--", "/opt/node", "/x/facta.js", "mcp", "--agent", "claude-code"];
  const env = (): NodeJS.ProcessEnv => {
    const { CLAUDE_CONFIG_DIR: _unset, ...rest } = process.env;
    return { ...rest, HOME: scratch, USERPROFILE: scratch, FAKE_CLAUDE_LOG: join(scratch, "claude.log") };
  };
  /** Starts `fake-claude.mjs` with Node; only the last test here uses `exec`, the runner `facta init` uses. */
  const claude = (args: string[], extra: NodeJS.ProcessEnv = {}): Promise<Ran> => run(process.execPath, [join(E2E, "fake-bin/fake-claude.mjs"), ...args], { ...env(), ...extra });
  const state = async (dir = scratch): Promise<unknown> => JSON.parse(await readFile(join(dir, ".claude.json"), "utf8"));

  it(
    "answers --version with a version that supports hook args",
    async () => {
      const ran = await claude(["--version"]);
      expect(ran).toMatchObject({ code: 0, stdout: "2.1.357 (Claude Code)\n" });
      expect(claudeCodeHookSupport(ran.stdout)).toBe("supported");
    },
    PROCESS_TEST_TIMEOUT_MS,
  );

  it(
    "writes the server on `mcp add`, refuses a second one, and logs the argv",
    async () => {
      await writeFile(join(scratch, ".claude.json"), JSON.stringify({ theme: "dark", mcpServers: { other: { command: "x" } } }));
      expect((await claude(registration)).code).toBe(0);
      expect(await state()).toEqual({
        theme: "dark",
        mcpServers: { other: { command: "x" }, facta: { type: "stdio", command: "/opt/node", args: ["/x/facta.js", "mcp", "--agent", "claude-code"], env: {} } },
      });
      expect((await claude(registration)).code).toBe(1);
      const logged = (await read(join(scratch, "claude.log"))).split("\n").filter(Boolean);
      expect(JSON.parse(logged[0] ?? "null")).toEqual(registration);
    },
    PROCESS_TEST_TIMEOUT_MS,
  );

  it(
    "removes the server on `mcp remove`, and exits 1 when there is none",
    async () => {
      const remove = ["mcp", "remove", "facta", "--scope", "user"];
      const absent = await claude(remove);
      expect(absent.code).toBe(1);
      expect(absent.stderr).toContain('No MCP server named "facta" in user scope');
      await claude(registration);
      expect((await claude(remove)).code).toBe(0);
      expect(await state()).toEqual({ mcpServers: {} });
    },
    PROCESS_TEST_TIMEOUT_MS,
  );

  it(
    "keeps its state under CLAUDE_CONFIG_DIR when that is set, and fails `mcp get`",
    async () => {
      const configDir = join(scratch, "config");
      await mkdir(configDir);
      expect((await claude(registration, { CLAUDE_CONFIG_DIR: configDir })).code).toBe(0);
      expect(await state(configDir)).toHaveProperty("mcpServers.facta");
      expect((await claude(["mcp", "get", "facta"])).code).toBe(1);
    },
    PROCESS_TEST_TIMEOUT_MS,
  );

  it(
    "is run by the registration `facta init` uses: added, then present, then replaced",
    async () => {
      // `exec` passes this process's environment on, so it is pointed at the scratch home for the test.
      const saved = { ...process.env };
      Object.assign(process.env, { HOME: scratch, USERPROFILE: scratch, FAKE_CLAUDE_LOG: join(scratch, "claude.log") });
      delete process.env.CLAUDE_CONFIG_DIR;
      try {
        const stateFile = join(scratch, ".claude.json");
        const server = { exec, claude: FAKE_CLAUDE, stateFile, nodePath: process.execPath, entry: join(scratch, "a b", "facta.js") };
        expect(await registerClaudeMcp(server)).toBe("added");
        expect(await readClaudeMcp(stateFile)).toMatchObject({ state: "registered", command: process.execPath });
        expect(await registerClaudeMcp(server)).toBe("present");
        expect(await registerClaudeMcp({ ...server, entry: join(scratch, "b", "facta.js") })).toBe("replaced");
      } finally {
        for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
        Object.assign(process.env, saved);
      }
    },
    PROCESS_TEST_TIMEOUT_MS,
  );
});
