import { homedir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { resolveModelsDir } from "../../src/shared/models-dir.ts";

describe("resolveModelsDir", () => {
  it("is models under FACTA_HOME", () => {
    expect(resolveModelsDir({ FACTA_HOME: "/made/up" })).toBe(join("/made/up", "models"));
  });

  it.each([{}, { FACTA_HOME: "" }])("is ~/.facta/models for %j", (env) => {
    expect(resolveModelsDir(env)).toBe(join(homedir(), ".facta", "models"));
  });
});
