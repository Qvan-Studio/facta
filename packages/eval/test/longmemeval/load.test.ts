import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { loadRawInstances } from "../../src/longmemeval/load.ts";

describe("loadRawInstances", () => {
  it("reads and validates the fixture", async () => {
    const raw = await loadRawInstances(fileURLToPath(new URL("../fixtures/mini-longmemeval.json", import.meta.url)));
    expect(raw.map((r) => r.question_id)).toEqual(["q1", "q2", "q3", "q4_abs"]);
  });

  it("rejects a file that does not match the schema, naming the file", async () => {
    const dir = await mkdtemp(join(tmpdir(), "facta-eval-load-"));
    try {
      const path = join(dir, "bad.json");
      await writeFile(path, JSON.stringify([{ question_id: "q1" }]));
      await expect(loadRawInstances(path)).rejects.toThrow(/bad\.json/);
      await writeFile(path, "not json");
      await expect(loadRawInstances(path)).rejects.toThrow(/bad\.json/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
