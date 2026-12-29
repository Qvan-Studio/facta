import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { relay as relayStep, StepFailure, type InitContext } from "../../src/cli/init-steps/index.ts";
import { createInitContext } from "../../src/cli/wire.ts";
import type { Logger } from "../../src/daemon/log.ts";
import type { FactaPaths } from "../../src/home/paths.ts";
import { useRelays } from "../support/relay.ts";
import { startGroupIn, useSyncHomes } from "../support/sync-homes.ts";

/* `facta init --relay` against a relay that creates a group only with its create token. */

const VARIABLE = "FACTA_RELAY_CREATE_TOKEN";
const token = ["test", "create-token"].join("-");
const wrongToken = ["wrong", "create-token"].join("-");

describe("facta init --relay on a relay with a create token", { timeout: 20_000 }, () => {
  const relays = useRelays();
  const { home, daemon } = useSyncHomes();
  afterEach(() => void vi.unstubAllEnvs());

  /** The context `facta init` builds, with `value` as the variable in its environment. */
  async function contextFor(paths: FactaPaths, url: string, value: string | undefined, printed: string[] = []): Promise<InitContext> {
    vi.stubEnv("FACTA_HOME", paths.home);
    vi.stubEnv(VARIABLE, value);
    return createInitContext({ print: (text) => void printed.push(text), progress: null }, { relayUrl: url });
  }

  /** A home with sync keys and nothing registered; a daemon on it when `running`. */
  async function device(running: boolean, log?: Logger) {
    const paths = await home({ sync: { mode: "manual" } });
    await startGroupIn(paths);
    return { paths, daemon: running ? await daemon(paths, log) : null };
  }

  /** The relay step as `init` applies it: its failure, or undefined. */
  async function applied(ctx: InitContext): Promise<StepFailure | undefined> {
    return relayStep.apply(ctx).then(
      () => undefined,
      (error: unknown) => {
        if (error instanceof StepFailure) return error;
        throw error;
      },
    );
  }

  describe.each([
    ["with a running daemon", true],
    ["without a daemon", false],
  ])("%s", (_name, running) => {
    it("registers the group with the right token", async () => {
      const { url } = await relays(undefined, { createToken: token });
      const { paths } = await device(running);
      const ctx = await contextFor(paths, url, token);
      expect(await applied(ctx)).toBeUndefined();
      expect(await ctx.relay?.state()).toBe("registered");
    });

    it.each([
      ["no token", undefined],
      ["a wrong token", wrongToken],
    ])("with %s fails and names the variable", async (_case, value) => {
      const { url } = await relays(undefined, { createToken: token });
      const { paths } = await device(running);
      const printed: string[] = [];
      const ctx = await contextFor(paths, url, value, printed);
      const failure = await applied(ctx);
      expect(failure?.message).toContain("may need a create token (set FACTA_RELAY_CREATE_TOKEN");
      expect(failure?.message).toContain("no room for another group");
      expect(failure?.manual).toContain(VARIABLE);
      expect(await ctx.relay?.state()).toBe("unregistered");
      expect([failure?.message, failure?.manual, ...printed].join("\n")).not.toContain(wrongToken);
    });
  });

  it("takes the variable out of the environment, so that no program it starts gets it", async () => {
    const { paths } = await device(false);
    const ctx = await contextFor(paths, "https://relay.example.com", token);
    expect(process.env[VARIABLE]).toBeUndefined();
    expect(ctx.env[VARIABLE]).toBeUndefined();
  });

  it.each([
    ["an empty value", ""],
    ["a line break", `${token}\nmore`],
    ["a character outside ASCII", `${token}-é`],
    ["a space at the end", `${token} `],
    ["too many characters", "x".repeat(1025)],
  ])("refuses %s before anything is sent, without repeating it", async (_case, value) => {
    const { paths } = await device(false);
    const error = await contextFor(paths, "https://relay.example.com", value).then(
      () => undefined,
      (reason: unknown) => reason as Error,
    );
    expect(error?.message).toContain(VARIABLE);
    if (value !== "") expect(error?.message).not.toContain(value);
    expect(error?.message).not.toContain(token);
  });

  it("does not check the variable when no relay is set up", async () => {
    const paths = await home();
    vi.stubEnv("FACTA_HOME", paths.home);
    vi.stubEnv(VARIABLE, "");
    await expect(createInitContext({ print: () => undefined, progress: null })).resolves.toBeDefined();
  });

  /** Every file under `dir` that holds `needle`. */
  async function filesWith(dir: string, needle: string): Promise<string[]> {
    const entries = await readdir(dir, { recursive: true, withFileTypes: true });
    const files = entries.filter((e) => e.isFile()).map((e) => join(e.parentPath, e.name));
    const contents = await Promise.all(files.map((file) => readFile(file)));
    return files.filter((_file, i) => contents[i]?.includes(needle));
  }

  function recorder(lines: string[]): Logger {
    const write = (msg: string, fields?: object): void => void lines.push(JSON.stringify({ msg, ...fields }));
    const log: Logger = { debug: write, info: write, warn: write, error: write, child: () => log };
    return log;
  }

  it("leaves the token in no log line, status, answer, config.json or database", async () => {
    const relay = await relays(undefined, { createToken: token });
    const logged: string[] = [];
    const printed: string[] = [];
    const { paths, daemon: one } = await device(true, recorder(logged));
    // One refused attempt with a token and one that works: both paths that could write it down.
    const refused = await applied(await contextFor(paths, relay.url, wrongToken, printed));
    const afterRefusal = await one?.client.call("sync.status", {});
    expect(afterRefusal?.sync.lastError).toContain(VARIABLE);
    expect(await applied(await contextFor(paths, relay.url, token, printed))).toBeUndefined();
    const status = [afterRefusal, await one?.client.call("sync.status", {}), await one?.client.call("daemon.status", {})];
    const texts = [refused?.message, refused?.manual, ...logged, ...printed, JSON.stringify(status)].join("\n");

    expect(logged.join()).toContain("sync failed"); // the recorder is wired to the daemon
    for (const secret of [token, wrongToken]) {
      expect(texts).not.toContain(secret);
      expect(await filesWith(paths.home, secret)).toEqual([]);
      expect(await filesWith(relay.dataDir, secret)).toEqual([]);
    }
    // The search itself can find something in these files.
    await writeFile(join(paths.home, "leak.txt"), token);
    expect(await filesWith(paths.home, token)).toEqual([join(paths.home, "leak.txt")]);
  });

  it("answers invalid params without repeating the value", async () => {
    const { daemon: one } = await device(true);
    const long = token.repeat(100);
    const error = await one?.client.call("sync.register", { createToken: long }).then(
      () => undefined,
      (reason: unknown) => reason as Error & { data?: unknown },
    );
    expect(error?.message).toBe("Invalid params");
    expect(error?.data).toEqual({ paths: ["createToken"] });
  });
});
