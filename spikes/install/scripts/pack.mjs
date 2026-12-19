// Assembles dist/<candidate>/ (sources + package.json from templates/) for a candidate.
// node-sqlite and better-sqlite3 are then packed with `npm pack` into dist/<candidate>.tgz.
// bun only gets the directory (it is built with `bun build --compile`, not packed).
// stdout: the absolute path of the tarball (or of the directory for bun), nothing else.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const CANDIDATES = {
  "node-sqlite": { driver: "node-sqlite.mjs", bin: "bin-node-sqlite.mjs", packed: true },
  "better-sqlite3": { driver: "better-sqlite3.mjs", bin: "bin-better-sqlite3.mjs", packed: true },
  bun: { driver: "bun-sqlite.mjs", bin: "bin-bun.mjs", packed: false },
};

const candidate = process.argv[2];
const spec = CANDIDATES[candidate];
if (!spec) {
  console.error(`usage: pack.mjs <${Object.keys(CANDIDATES).join("|")}>`);
  process.exit(2);
}

const pkgDir = path.join(root, "dist", candidate);
fs.rmSync(pkgDir, { recursive: true, force: true });
fs.mkdirSync(path.join(pkgDir, "src", "drivers"), { recursive: true });

const copy = (from, to) => fs.copyFileSync(path.join(root, from), path.join(pkgDir, to));
copy("src/checks.mjs", "src/checks.mjs");
copy("src/pkg-info.mjs", "src/pkg-info.mjs");
if (candidate === "bun") {
  copy("src/bun-embedded.mjs", "src/bun-embedded.mjs");
  copy("src/bun-preload.mjs", "src/bun-preload.mjs");
}
copy(`src/drivers/${spec.driver}`, `src/drivers/${spec.driver}`);
copy(`src/${spec.bin}`, `src/${spec.bin}`);
copy(`templates/${candidate}.package.json`, "package.json");

if (!spec.packed) {
  console.log(pkgDir);
  process.exit(0);
}

// On Windows npm is npm.cmd, which needs a shell.
execFileSync("npm", ["pack", "--pack-destination", path.join(root, "dist")], {
  cwd: pkgDir,
  shell: process.platform === "win32",
  // stdout must carry only the tarball path printed below.
  stdio: ["ignore", "ignore", "inherit"],
});
// Built from the manifest, not from npm's output, whose shape can change between npm versions.
const manifest = JSON.parse(fs.readFileSync(path.join(pkgDir, "package.json"), "utf8"));
const packed = `${manifest.name}-${manifest.version}.tgz`;
const tgz = path.join(root, "dist", `${candidate}.tgz`);
fs.renameSync(path.join(root, "dist", packed), tgz);
console.log(tgz);
