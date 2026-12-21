import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { resolveRequestScopes } from "../../src/daemon/scope-context.ts";
import { useTempDirs } from "../support/temp-dir.ts";

describe("resolveRequestScopes", () => {
  const makeDir = useTempDirs();

  it("returns only global without a cwd", async () => {
    expect(await resolveRequestScopes()).toEqual({ repo: null, currentScope: null, scopes: ["global"] });
  });

  it("returns only global outside a repository", async () => {
    const result = await resolveRequestScopes(await makeDir());
    expect(result).toEqual({ repo: null, currentScope: null, scopes: ["global"] });
  });

  it("returns the repository scope first, then global", async () => {
    const root = await makeDir();
    await mkdir(join(root, ".git"));
    await writeFile(join(root, ".git", "config"), '[remote "origin"]\n\turl = git@github.com:acme/widgets.git\n');
    expect(await resolveRequestScopes(root)).toEqual({
      repo: { scope: "repo:acme/widgets", root },
      currentScope: "repo:acme/widgets",
      scopes: ["repo:acme/widgets", "global"],
    });
  });
});
