import { existsSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { nodeIn } from "../../home/install-paths.ts";
import { isComplete } from "./copy-version.ts";
import type { InstallLayout } from "./layout.ts";

/*
 * Which Node launchers and agent settings run: Facta's own copy, or the one running `init`. `node`
 * is deliberately not looked up on PATH: a version manager such as fnm puts a per-shell temporary
 * link there.
 */

/** `<prefix>/Cellar/<formula>/<version>/bin/node` */
const CELLAR_NODE = /^(.*)\/Cellar\/([^/]+)\/[^/]+\/bin\/node$/;

/**
 * `execPath`, except for Homebrew's versioned Cellar path, which `brew upgrade` removes: there the
 * `opt` link is used, when it leads to the same file.
 */
export async function stableNodePath(execPath: string, realpath: (path: string) => Promise<string>): Promise<string> {
  const match = CELLAR_NODE.exec(execPath);
  if (match === null) return execPath;
  const opt = `${match[1]}/opt/${match[2]}/bin/node`;
  try {
    return (await realpath(opt)) === (await realpath(execPath)) ? opt : execPath;
  } catch {
    return execPath;
  }
}

/** What `process.config.variables` says about a library that is built in. */
const NOT_SHARED: ReadonlySet<unknown> = new Set([false, 0, "false", undefined]);

/** Beside the flags, Node 26 lists each library's directories; a library that is built in has none. */
const isShared = (value: unknown): boolean => (Array.isArray(value) ? value.length > 0 : !NOT_SHARED.has(value));

/** False when this Node needs shared libraries that a copy would leave behind. */
export function isSelfContained(variables: Readonly<Record<string, unknown>>): boolean {
  const shared = Object.entries(variables).filter(([name]) => name.startsWith("node_shared"));
  // Without a single such variable nothing is known about this build.
  return shared.length > 0 && !shared.some(([, value]) => isShared(value));
}

export interface NodeChoice {
  /** What launchers and agents run. */
  readonly nodePath: string;
  /** The binary to copy into the new version, or null. */
  readonly copyFrom: string | null;
}

export interface NodeQuestion {
  readonly layout: InstallLayout;
  /** The version `init` is installing. */
  readonly version: string;
  readonly execPath: string;
  readonly variables: Readonly<Record<string, unknown>>;
  /** `--system-node` */
  readonly systemNode: boolean;
  readonly platform: NodeJS.Platform;
}

/** An installed version keeps the Node it was installed with. */
export async function chooseNode(question: NodeQuestion): Promise<NodeChoice> {
  const { layout, version, execPath, variables, systemNode, platform } = question;
  const own = nodeIn(layout.current, platform);
  const versionDir = layout.versionDir(version);
  const installed = await isComplete(versionDir);
  if (installed && existsSync(nodeIn(versionDir, platform))) return { nodePath: own, copyFrom: null };
  if (installed || systemNode || !isSelfContained(variables)) {
    return { nodePath: await stableNodePath(execPath, realpath), copyFrom: null };
  }
  return { nodePath: own, copyFrom: await realpath(execPath) };
}
