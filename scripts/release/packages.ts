// What a release publishes, and how the scripts read it. They read package.json files and the
// version file as text or data, and never import from packages/*/src.
import { readdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";

/** Publish order matters: dependencies first. */
export const PUBLISHED_PACKAGES = ["protocol", "relay", "facta"] as const; // dirs under packages/
export type PublishedPackage = (typeof PUBLISHED_PACKAGES)[number];

export const ROOT_DIR = resolve(import.meta.dirname, "../..");
/** The version compiled into the CLI and the daemon. */
export const VERSION_FILE = "packages/facta/src/ipc/version.ts";

export type Manifest = Readonly<Record<string, unknown>>;

export const manifestPath = (dir: string): string => `packages/${dir}/package.json`;

export async function readManifest(rootDir: string, dir: string): Promise<Manifest> {
  return JSON.parse(await readFile(join(rootDir, manifestPath(dir)), "utf8")) as Manifest;
}

/** Every directory under packages/ that has a manifest, published or not. */
export async function workspaceDirs(rootDir: string): Promise<string[]> {
  const entries = await readdir(join(rootDir, "packages"), { withFileTypes: true });
  return entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
}

const VERSION_DECLARATION = /^(export const FACTA_VERSION = ")([^"\r\n]*)(";)/gm;

function findDeclaration(source: string): RegExpMatchArray {
  const [match, ...others] = [...source.matchAll(VERSION_DECLARATION)];
  if (match === undefined || others.length > 0) {
    throw new Error(`${VERSION_FILE} must declare \`export const FACTA_VERSION = "…";\` exactly once.`);
  }
  return match;
}

export const declaredVersion = (source: string): string => findDeclaration(source)[2] ?? "";

export function withDeclaredVersion(source: string, version: string): string {
  findDeclaration(source);
  return source.replace(VERSION_DECLARATION, `$1${version}$3`);
}
