import { readdir, readFile, writeFile } from "node:fs/promises";
import type * as FsPromises from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { readUserFile, writeUserFile } from "../../../src/cli/agents/json-file.ts";
import { useTempDirs } from "../../support/temp-dir.ts";

const disk = vi.hoisted(() => ({ full: false }));

/** A full disk: the file is created, only part of it arrives, then the write fails. */
vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof FsPromises>();
  const noSpace = (): Error => Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
  return {
    ...real,
    writeFile: async (...args: Parameters<typeof real.writeFile>) => {
      if (!disk.full) return real.writeFile(...args);
      await real.writeFile(args[0], "part", args[2]);
      throw noSpace();
    },
    open: async (...args: Parameters<typeof real.open>) => {
      const handle = await real.open(...args);
      if (disk.full) {
        handle.writeFile = async () => {
          await handle.write("part");
          throw noSpace();
        };
      }
      return handle;
    },
  };
});

describe("a backup that cannot be written in full", () => {
  const tempDir = useTempDirs();

  it("leaves no partial backup, which later runs would keep for good", async () => {
    const dir = await tempDir();
    const path = join(dir, "settings.json");
    await writeFile(path, "original\n");

    disk.full = true;
    await expect(writeUserFile(await readUserFile(path), "new\n")).rejects.toThrow("no space");
    disk.full = false;

    expect(await readdir(dir)).toEqual(["settings.json"]);
    expect(await readFile(path, "utf8")).toBe("original\n");
  });
});
