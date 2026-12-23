import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parseCalibrateArgs } from "../../src/calibrate/args.ts";

const CLI = fileURLToPath(new URL("../../src/cli/calibrate.ts", import.meta.url));
const COMMITTED = /calibration\/bge-base-en-v1\.5-q8-4d6cd88\.json$/;

describe("parseCalibrateArgs", () => {
  it("defaults to every step on the dev split, writing the committed file", () => {
    const args = parseCalibrateArgs([]);
    expect(args).toMatchObject({ step: "all", size: 10_000 });
    expect(args.outPath).toMatch(COMMITTED);
  });

  it("never lets a partial or small run overwrite the committed file by default", () => {
    expect(parseCalibrateArgs(["--step", "pairs"]).outPath).not.toMatch(COMMITTED);
    expect(parseCalibrateArgs(["--size", "2000"]).outPath).not.toMatch(COMMITTED);
  });

  it.each(["test", "all", "train"])("refuses --split %s", (split) => {
    expect(() => parseCalibrateArgs(["--split", split])).toThrow("calibration runs on the dev split only");
  });

  it("accepts --split dev, and refuses an unknown step or flag", () => {
    expect(() => parseCalibrateArgs(["--split", "dev"])).not.toThrow();
    expect(() => parseCalibrateArgs(["--step", "boosts"])).toThrow(/--step/);
    expect(() => parseCalibrateArgs(["--backend", "bm25"])).toThrow();
  });
});

describe("the calibrate CLI", () => {
  // The cache is a FILE: if the refusal broke, the fetch would fail at once (exit 1) instead of
  // downloading the dataset and loading a model, and FACTA_HOME keeps it away from the real home.
  it("exits 2 on --split test before fetching anything", () => {
    const home = mkdtempSync(join(tmpdir(), "facta-calibrate-"));
    const notADirectory = join(home, "cache");
    writeFileSync(notADirectory, "");
    try {
      const result = spawnSync(process.execPath, ["--conditions=facta-source", CLI, "--split", "test"], {
        encoding: "utf8",
        env: { ...process.env, FACTA_EVAL_CACHE: notADirectory, FACTA_HOME: home },
        timeout: 30_000,
      });
      expect(result.status).toBe(2);
      expect(result.stderr).toContain("calibration runs on the dev split only");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
