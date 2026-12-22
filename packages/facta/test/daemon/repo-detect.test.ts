import { execFileSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createRepoResolver, resolveRepo } from "../../src/daemon/repo-detect.ts";
import { useTempDirs } from "../support/temp-dir.ts";

const ORIGIN = '[remote "origin"]\n\turl = git@github.com:acme/widgets.git\n';

describe("resolveRepo", () => {
  const makeDir = useTempDirs();

  async function repo(config: string): Promise<string> {
    const root = await makeDir();
    await mkdir(join(root, ".git"), { recursive: true });
    await writeFile(join(root, ".git", "config"), config);
    return root;
  }

  it("resolves a plain repository", async () => {
    const root = await repo(ORIGIN);
    expect(await resolveRepo(root)).toEqual({ scope: "repo:acme/widgets", root });
  });

  it("walks up from a nested cwd", async () => {
    const root = await repo(ORIGIN);
    const nested = join(root, "src", "deep");
    await mkdir(nested, { recursive: true });
    expect(await resolveRepo(nested)).toEqual({ scope: "repo:acme/widgets", root });
  });

  it("reads a worktree through the gitdir file and commondir", async () => {
    const main = await repo(ORIGIN);
    const gitdir = join(main, ".git", "worktrees", "wt");
    await mkdir(gitdir, { recursive: true });
    await writeFile(join(gitdir, "commondir"), "../..\n");
    const worktree = await makeDir();
    await writeFile(join(worktree, ".git"), `gitdir: ${gitdir}\n`);
    expect(await resolveRepo(worktree)).toEqual({ scope: "repo:acme/widgets", root: worktree });
  });

  it("reads a submodule gitdir file that holds its own config", async () => {
    const gitdir = join(await makeDir(), "modules-x");
    await mkdir(gitdir, { recursive: true });
    await writeFile(join(gitdir, "config"), '[remote "origin"]\n\turl = https://github.com/acme/lib.git\n');
    const sub = await makeDir();
    await writeFile(join(sub, ".git"), `gitdir: ${gitdir}\n`);
    expect((await resolveRepo(sub))?.scope).toBe("repo:acme/lib");
  });

  it("resolves a relative gitdir against the directory holding the .git file", async () => {
    const root = await makeDir();
    await mkdir(join(root, "real-git"));
    await writeFile(join(root, "real-git", "config"), ORIGIN);
    await writeFile(join(root, ".git"), "gitdir: real-git\n");
    expect((await resolveRepo(root))?.scope).toBe("repo:acme/widgets");
  });

  it("prefers origin over an earlier remote", async () => {
    const root = await repo('[remote "up"]\n\turl = https://github.com/other/thing.git\n' + ORIGIN);
    expect((await resolveRepo(root))?.scope).toBe("repo:acme/widgets");
  });

  it("uses the first remote when there is no origin, ignoring comments and quotes", async () => {
    const root = await repo(
      '# note\n[core]\n\tbare = false\n; x\n[remote "up"]\n\turl = "https://github.com/acme/first.git"\n\tfetch = +refs/*\n[remote "b"]\n\turl = https://github.com/acme/second.git\n',
    );
    expect((await resolveRepo(root))?.scope).toBe("repo:acme/first");
  });

  it.skipIf(process.platform === "win32")("returns null at once when .git is a FIFO (an extracted archive, not a clone)", async () => {
    const dir = await makeDir();
    execFileSync("mkfifo", [join(dir, ".git")]);
    // A blocking read of the FIFO would hang this test until vitest's timeout.
    expect(await createRepoResolver()(dir)).toBeNull();
  }, 2000);

  it("returns null for a repository without a remote", async () => {
    expect(await resolveRepo(await repo("[core]\n\tbare = false\n"))).toBeNull();
  });

  it("returns null for a local remote", async () => {
    expect(await resolveRepo(await repo('[remote "origin"]\n\turl = /srv/git/widgets.git\n'))).toBeNull();
  });

  it("returns null when there is no .git anywhere above", async () => {
    expect(await resolveRepo(await makeDir())).toBeNull();
  });

  it("returns null for a relative cwd", async () => {
    expect(await resolveRepo("relative/dir")).toBeNull();
  });
});

describe("createRepoResolver cache", () => {
  const makeDir = useTempDirs();

  it("caches per cwd for 30 s and evicts the oldest past the entry cap", async () => {
    const root = await makeDir();
    await mkdir(join(root, ".git"));
    const config = join(root, ".git", "config");
    await writeFile(config, ORIGIN);
    let now = 1000;
    const resolver = createRepoResolver({ now: () => now, maxEntries: 2 });
    expect((await resolver(root))?.scope).toBe("repo:acme/widgets");
    await writeFile(config, '[remote "origin"]\n\turl = git@github.com:acme/changed.git\n');
    expect((await resolver(root))?.scope).toBe("repo:acme/widgets");
    now += 30_001;
    expect((await resolver(root))?.scope).toBe("repo:acme/changed");

    const other = await makeDir();
    const third = await makeDir();
    await resolver(other);
    await resolver(third); // evicts root (oldest)
    await writeFile(config, ORIGIN);
    expect((await resolver(root))?.scope).toBe("repo:acme/widgets");
  });
});
