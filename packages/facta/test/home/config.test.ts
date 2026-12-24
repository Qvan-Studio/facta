import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_OLLAMA_BASE_URL,
  DEFAULT_OLLAMA_MODEL,
  extractionEnabled,
  FactaConfigSchema,
  loadConfig,
  relayOrigin,
} from "../../src/home/config.ts";
import { factaPaths } from "../../src/home/paths.ts";
import { useTempDirs } from "../support/temp-dir.ts";

describe("loadConfig", () => {
  const makeDir = useTempDirs();
  const pathsIn = async () => factaPaths({ FACTA_HOME: await makeDir() });

  it("returns the defaults when the file is missing", async () => {
    expect(await loadConfig(await pathsIn())).toEqual({ daemon: { httpPort: 0 }, relay: null, sync: { mode: "auto", intervalSeconds: 30 }, logLevel: "info" });
  });

  it("applies defaults for omitted keys and keeps unknown keys", async () => {
    const paths = await pathsIn();
    await writeFile(paths.config, JSON.stringify({ logLevel: "debug", later: { flag: "x" } }));
    expect(await loadConfig(paths)).toEqual({ daemon: { httpPort: 0 }, relay: null, sync: { mode: "auto", intervalSeconds: 30 }, logLevel: "debug", later: { flag: "x" } });
  });

  it("fails on an invalid known key and names its path", async () => {
    const paths = await pathsIn();
    await writeFile(paths.config, JSON.stringify({ daemon: { httpPort: 99999 } }));
    await expect(loadConfig(paths)).rejects.toThrow(/daemon\.httpPort/);
  });

  it("fails on a bad log level, naming the key but not echoing the value", async () => {
    const paths = await pathsIn();
    await writeFile(paths.config, JSON.stringify({ logLevel: "chatty" }));
    const error = (await loadConfig(paths).then(() => undefined, (e: unknown) => e)) as Error;
    expect(error.message).toMatch(/logLevel/);
    expect(error.message).not.toContain("chatty");
  });

  it("fails on invalid JSON without echoing the content", async () => {
    const paths = await pathsIn();
    await writeFile(paths.config, "{oops");
    await expect(loadConfig(paths)).rejects.toThrow(/not valid JSON/);
  });
});

describe("the extraction config", () => {
  const parse = (extraction: unknown) => FactaConfigSchema.safeParse({ extraction });
  const messages = (extraction: unknown): string => parse(extraction).error?.issues.map((i) => i.message).join("; ") ?? "";
  const remote = { provider: "openai-compatible", baseUrl: "https://api.example.com/v1", model: "m", apiKeyEnv: "EXAMPLE_API_KEY" };

  it("is off unless enabled, and defaults to a local Ollama", () => {
    expect(extractionEnabled(FactaConfigSchema.parse({}))).toBe(false);
    expect(parse({}).data?.extraction).toEqual({ enabled: false, provider: "ollama" });
    expect(extractionEnabled(FactaConfigSchema.parse({ extraction: {} }))).toBe(false);
    expect(extractionEnabled(FactaConfigSchema.parse({ extraction: { enabled: true } }))).toBe(true);
    expect([DEFAULT_OLLAMA_MODEL, DEFAULT_OLLAMA_BASE_URL]).toEqual(["qwen2.5:7b-instruct", "http://127.0.0.1:11434"]);
  });

  it.each(["apiKey", "key", "token", "secret"])("refuses a %s field with advice", (field) => {
    expect(messages({ [field]: "made-up" })).toContain("put the key in an environment variable and set apiKeyEnv");
  });

  it("names that advice when loading, without echoing the value", async () => {
    const dir = await mkdtemp(join(tmpdir(), "facta-config-"));
    try {
      const paths = factaPaths({ FACTA_HOME: dir });
      await writeFile(paths.config, JSON.stringify({ extraction: { apiKey: "made-up-value" } }));
      const error = (await loadConfig(paths).then(() => undefined, (e: unknown) => e)) as Error;
      expect(error.message).toContain("put the key in an environment variable and set apiKeyEnv");
      expect(error.message).not.toContain("made-up-value");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it.each(["baseUrl", "model", "apiKeyEnv"])("needs %s for openai-compatible", (field) => {
    const without = Object.fromEntries(Object.entries(remote).filter(([key]) => key !== field));
    expect(parse(remote).success).toBe(true);
    expect(parse(without).success).toBe(false);
  });

  it.each([
    ["https://api.example.com/v1", true],
    ["http://127.0.0.1:8080/v1", true],
    ["http://localhost:8080/v1", true],
    ["http://[::1]:8080/v1", true],
    ["http://api.example.com/v1", false],
    ["http://127.0.0.1.example.com/v1", false],
    ["https://user:pass@api.example.com/v1", false],
    ["https://api.example.com/v1?key=made-up", false],
    ["ftp://api.example.com", false],
  ])("openai-compatible baseUrl %s is accepted: %s", (baseUrl, ok) => {
    expect(parse({ ...remote, baseUrl }).success).toBe(ok);
  });

  it("refuses an unknown key, a relative transcript root and a key name that is not a variable", () => {
    expect(parse({ modle: "x" }).success).toBe(false);
    expect(parse({ transcriptRoots: ["relative/dir"] }).success).toBe(false);
    expect(parse({ apiKeyEnv: "not a variable" }).success).toBe(false);
  });
});

describe("relay and sync settings", () => {
  it.each([
    ["https://relay.example.com", "https://relay.example.com"],
    ["https://relay.example.com/", "https://relay.example.com"],
    ["HTTPS://Relay.Example.com:443", "https://relay.example.com"],
    ["http://127.0.0.1:8710", "http://127.0.0.1:8710"],
    ["http://localhost:8710", "http://localhost:8710"],
    ["http://[::1]:8710", "http://[::1]:8710"],
  ])("takes %s", (url, origin) => {
    expect(relayOrigin(url)).toBe(origin);
  });

  it.each([
    "ftp://relay.example.com",
    "http://relay.example.com",
    "https://user:pw@relay.example.com",
    "https://relay.example.com/path",
    "https://relay.example.com/?q=1",
    "relay.example.com",
    "",
  ])("refuses %s", (url) => {
    expect(relayOrigin(url)).toBeNull();
  });

  it("normalizes a configured relay and refuses a bad one or a bad interval", () => {
    expect(FactaConfigSchema.parse({ relay: { url: "https://relay.example.com/" } }).relay).toEqual({ url: "https://relay.example.com" });
    expect(FactaConfigSchema.parse({ sync: { mode: "manual" } }).sync).toEqual({ mode: "manual", intervalSeconds: 30 });
    for (const bad of [
      { relay: { url: "http://relay.example.com" } },
      { sync: { intervalSeconds: 0 } },
      { sync: { intervalSeconds: 1.5 } },
      { sync: { intervalSeconds: 10_000_000 } },
      { sync: { mode: "sometimes" } },
    ]) {
      expect(FactaConfigSchema.safeParse(bad).success).toBe(false);
    }
  });
});
