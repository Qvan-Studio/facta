import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { resolveWorkdir } from "../../src/mcp/workdir.ts";

const ARG = join(tmpdir(), "arg-dir");
const PROJECT = join(tmpdir(), "project-dir");
const PROCESS = join(tmpdir(), "process-dir");

describe("resolveWorkdir", () => {
  it("prefers the tool argument over CLAUDE_PROJECT_DIR and the process directory", () => {
    expect(resolveWorkdir(ARG, { CLAUDE_PROJECT_DIR: PROJECT }, PROCESS)).toBe(ARG);
  });

  it("falls back to CLAUDE_PROJECT_DIR, then to the process directory", () => {
    expect(resolveWorkdir(undefined, { CLAUDE_PROJECT_DIR: PROJECT }, PROCESS)).toBe(PROJECT);
    expect(resolveWorkdir(undefined, {}, PROCESS)).toBe(PROCESS);
  });

  it("ignores a relative argument and a relative or empty CLAUDE_PROJECT_DIR", () => {
    expect(resolveWorkdir("relative/dir", { CLAUDE_PROJECT_DIR: PROJECT }, PROCESS)).toBe(PROJECT);
    expect(resolveWorkdir("relative/dir", { CLAUDE_PROJECT_DIR: "also/relative" }, PROCESS)).toBe(PROCESS);
    expect(resolveWorkdir(undefined, { CLAUDE_PROJECT_DIR: "" }, PROCESS)).toBe(PROCESS);
  });
});
