// Finds an installed package's version without importing it. Used in-process by the checks
// (through require.resolve.paths) and by scripts/finalize.mjs (through explicit directories).
import fs from "node:fs";
import path from "node:path";

/**
 * @param {string[]} nodeModulesDirs directories that contain installed packages
 * @param {string} name package name, e.g. "sharp" or "@img/sharp-linux-x64"
 * @returns {string | undefined} the installed version, or undefined when absent
 */
export function readPackageVersion(nodeModulesDirs, name) {
  for (const dir of nodeModulesDirs) {
    try {
      const raw = fs.readFileSync(path.join(dir, ...name.split("/"), "package.json"), "utf8");
      const version = JSON.parse(raw).version;
      if (typeof version === "string") return version;
    } catch {
      // not in this directory; try the next one
    }
  }
  return undefined;
}

/** Whether sharp's per-platform optional dependency was installed, and its version. */
export function readSharpPlatformPackage(nodeModulesDirs, platform, arch) {
  const name = `@img/sharp-${platform}-${arch}`;
  const version = readPackageVersion(nodeModulesDirs, name);
  return version === undefined ? undefined : `${name}@${version}`;
}
