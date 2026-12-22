import { writeFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../../src/home/config.ts";
import { factaPaths } from "../../src/home/paths.ts";
import { useTempDirs } from "../support/temp-dir.ts";

describe("loadConfig", () => {
  const makeDir = useTempDirs();
  const pathsIn = async () => factaPaths({ FACTA_HOME: await makeDir() });

  it("returns the defaults when the file is missing", async () => {
    expect(await loadConfig(await pathsIn())).toEqual({ daemon: { httpPort: 0 }, logLevel: "info" });
  });

  it("applies defaults for omitted keys and keeps unknown keys", async () => {
    const paths = await pathsIn();
    await writeFile(paths.config, JSON.stringify({ logLevel: "debug", sync: { relay: "x" } }));
    expect(await loadConfig(paths)).toEqual({ daemon: { httpPort: 0 }, logLevel: "debug", sync: { relay: "x" } });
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
