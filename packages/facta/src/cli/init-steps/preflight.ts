import { npxCommand } from "../../home/npx-command.ts";
import { compareVersions } from "../install/compare-versions.ts";
import { readCurrent } from "../install/current-link.ts";
import { foreignCurrentMessage } from "../install/foreign-current.ts";
import { installLayout } from "../install/layout.ts";
import { findPackageSource } from "../install/package-source.ts";
import type { InitContext, InitStep, StepPlan } from "./contract.ts";

/*
 * What must hold before anything is written. `cli/commands/init.ts` also imports this before the
 * platform check, so nothing here may load a native module, even indirectly.
 */

/** `engines.node` of the package. */
const MIN_NODE_VERSION = "24.12.0";
const SUPPORTED: ReadonlySet<string> = new Set(["darwin/arm64", "linux/x64", "linux/arm64", "win32/x64"]);

/** Null means supported. */
export function unsupportedPlatformMessage(platform: NodeJS.Platform, arch: string): string | null {
  if (SUPPORTED.has(`${platform}/${arch}`)) return null;
  if (platform === "darwin" && arch === "x64") {
    return (
      "Facta does not support Intel Macs: its embedding runtime has no build for them. If this Mac has " +
      "Apple silicon, you are running the Intel build of Node; install the arm64 build and try again."
    );
  }
  return `Facta does not support ${platform}/${arch}. Supported: macOS on Apple silicon, Linux x64 and arm64, Windows x64.`;
}

/** Null means new enough. */
export function unsupportedNodeMessage(version: string): string | null {
  if (compareVersions(version, MIN_NODE_VERSION) >= 0) return null;
  return `Facta needs Node ${MIN_NODE_VERSION} or newer; this is ${version}.`;
}

async function check(ctx: InitContext): Promise<StepPlan> {
  const unsupported = unsupportedPlatformMessage(ctx.platform, ctx.arch);
  if (unsupported !== null) throw new Error(unsupported);
  const tooOld = unsupportedNodeMessage(ctx.nodeVersion);
  if (tooOld !== null) throw new Error(tooOld);
  await findPackageSource(ctx.entryPath); // throws for a source checkout or a linked install
  const layout = installLayout(ctx.paths.home);
  // Before the versions: another program's link must not be read as the Facta version in use.
  const foreign = await foreignCurrentMessage(layout);
  if (foreign !== null) throw new Error(foreign);
  const current = await readCurrent(layout);
  if (current !== null && compareVersions(current, ctx.version) > 0) {
    throw new Error(
      `Facta ${current} is installed, which is newer than this package (${ctx.version}). Run ${npxCommand("init", "latest")}.`,
    );
  }
  return { state: "present", detail: `Node ${ctx.nodeVersion} on ${ctx.platform}/${ctx.arch}` };
}

export const preflight: InitStep = { name: "preflight", plan: check, apply: () => Promise.resolve() };
