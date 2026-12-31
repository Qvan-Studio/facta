import { cpSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

/*
 * A copy of the built package one patch version newer, for the upgrade E2E:
 *
 *   node bump-version.mjs --from packages/facta --to <new dir>      then `bun pm pack` in <new dir>
 *
 * The workspace packages it depends on must be its siblings. The copy lies outside the workspace, so
 * their `workspace:` ranges are replaced; the daemon reports the compiled FACTA_VERSION, so that is
 * bumped too.
 */

const COPIED = ["bin", "dist", "README.md"];
const WORKSPACE_PREFIX = "@qvan-studio/facta-";

const json = (path) => JSON.parse(readFileSync(path, "utf8"));

/** The next patch version, without a prerelease suffix: newer than `0.1.0-rc.1` and `0.1.0` alike. */
function bumpPatch(version) {
  const found = /^(\d+)\.(\d+)\.(\d+)(?:-[0-9A-Za-z.-]+)?$/.exec(version);
  if (found === null) throw new Error(`Cannot bump the version "${version}"`);
  return `${found[1]}.${found[2]}.${Number(found[3]) + 1}`;
}

function bumpCompiled(path, from, to) {
  const source = readFileSync(path, "utf8");
  const declared = `FACTA_VERSION = "${from}"`;
  if (!source.includes(declared)) throw new Error(`${path} does not declare ${declared}`);
  writeFileSync(path, source.replace(declared, `FACTA_VERSION = "${to}"`));
}

/** `workspace:` ranges become the version of the sibling: `@qvan-studio/facta-relay` lies in `relay`. */
function withoutWorkspaceRanges(dependencies, packagesDir) {
  const pinned = Object.entries(dependencies).map(([name, range]) => {
    if (!range.startsWith("workspace:")) return [name, range];
    return [name, json(join(packagesDir, name.slice(WORKSPACE_PREFIX.length), "package.json")).version];
  });
  return Object.fromEntries(pinned);
}

/** Returns the new version. */
export function makeNewer(from, to) {
  const { devDependencies: _dev, ...manifest } = json(join(from, "package.json"));
  const version = bumpPatch(manifest.version);
  for (const name of COPIED) cpSync(join(from, name), join(to, name), { recursive: true });
  const dependencies = withoutWorkspaceRanges(manifest.dependencies, dirname(resolve(from)));
  writeFileSync(join(to, "package.json"), `${JSON.stringify({ ...manifest, version, dependencies }, null, 2)}\n`);
  bumpCompiled(join(to, "dist", "ipc", "version.js"), manifest.version, version);
  return version;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { values } = parseArgs({ options: { from: { type: "string" }, to: { type: "string" } } });
  if (!values.from || !values.to) throw new Error("Usage: bump-version.mjs --from <package dir> --to <new dir>");
  process.stdout.write(`${makeNewer(resolve(values.from), resolve(values.to))}\n`);
}
