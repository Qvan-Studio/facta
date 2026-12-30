import { execFile } from "node:child_process";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { checkPackDir, RUNTIME } from "../../release/check-pack.ts";
import { packPackages, tarballName } from "../../release/pack.ts";
import { workspace } from "./workspace.ts";

// These run the real `bun pm pack` and `tar` on a made-up workspace with no dependencies.
async function packed(): Promise<{ root: string; out: string; paths: string[] }> {
  const files = { files: ["dist"] };
  const root = await workspace({ manifests: { protocol: files, relay: files, facta: files } });
  await writeFile(join(root, "LICENSE"), "Made-up licence.\n");
  for (const dir of ["protocol", "relay", "facta"]) await writeFile(join(root, "packages", dir, "README.md"), "x\n");
  for (const file of RUNTIME.files) {
    const path = join(root, "packages/facta", file);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, "x\n");
  }
  const out = await mkdtemp(join(tmpdir(), "facta-tarballs-"));
  return { root, out, paths: await packPackages(root, out) };
}

const list = async (tarball: string): Promise<string> =>
  (await promisify(execFile)("tar", ["-tzf", tarball])).stdout;

describe("tarballName", () => {
  it("is the name bun gives a scoped package", () => {
    expect(tarballName("protocol", "0.2.0-rc.1")).toBe("qvan-studio-facta-protocol-0.2.0-rc.1.tgz");
    expect(tarballName("facta", "0.2.0")).toBe("qvan-studio-facta-0.2.0.tgz");
  });
});

describe("packPackages and checkPackDir", () => {
  it("packs the published packages in publish order, each with the licence", async () => {
    const { paths } = await packed();
    expect(paths.map((path) => basename(path))).toEqual(
      ["facta-protocol", "facta-relay", "facta"].map((name) => `qvan-studio-${name}-0.2.0.tgz`),
    );
    for (const path of paths) expect(await list(path)).toContain("package/LICENSE");
  });

  it("reports what the real tarballs are missing", async () => {
    const { out } = await packed();
    // The protocol fixture has no golden vectors; the other two packages have nothing to report.
    expect(await checkPackDir(out, "0.2.0")).toEqual([
      expect.stringMatching(/facta-protocol-0\.2\.0\.tgz: .*test\/golden/),
    ]);
  });

  it("reports a missing tarball and an unexpected one", async () => {
    const { out } = await packed();
    await writeFile(join(out, "stray.tgz"), "");
    const errors = await checkPackDir(out, "0.3.0");
    expect(errors).toContainEqual(expect.stringMatching(/missing.*qvan-studio-facta-0\.3\.0\.tgz/));
    expect(errors).toContainEqual(expect.stringMatching(/unexpected.*stray\.tgz/));
  });
});
