// `bun run release:pack <outDir>`: one tarball per published package. `bun pm pack` rewrites
// `workspace:*` ranges to exact versions, which `npm pack` would not do.
import { execFileSync } from "node:child_process";
import { copyFile, mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { type PublishedPackage, PUBLISHED_PACKAGES, readManifest, ROOT_DIR } from "./packages.ts";

export function tarballName(dir: PublishedPackage, version: string): string {
  const name = dir === "facta" ? "facta" : `facta-${dir}`;
  return `qvan-studio-${name}-${version}.tgz`;
}

/** Returns the tarball paths, in publish order. */
export async function packPackages(rootDir: string, outDir: string): Promise<string[]> {
  const destination = resolve(outDir);
  await mkdir(destination, { recursive: true });
  const paths: string[] = [];
  for (const dir of PUBLISHED_PACKAGES) {
    const packageDir = join(rootDir, "packages", dir);
    // Copied at pack time, so the packages cannot drift from the repository's licence.
    await copyFile(join(rootDir, "LICENSE"), join(packageDir, "LICENSE"));
    execFileSync("bun", ["pm", "pack", "--destination", destination, "--quiet"], {
      cwd: packageDir,
      stdio: ["ignore", "ignore", "inherit"],
    });
    const { version } = await readManifest(rootDir, dir);
    paths.push(join(destination, tarballName(dir, String(version))));
  }
  return paths;
}

async function main(args: readonly string[]): Promise<void> {
  const [outDir, ...rest] = args;
  if (outDir === undefined || rest.length > 0) throw new Error("Usage: bun run release:pack <outDir>");
  console.log(JSON.stringify(await packPackages(ROOT_DIR, outDir)));
}

if (import.meta.main) {
  main(process.argv.slice(2)).catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
