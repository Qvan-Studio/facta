import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { ensureVerifiedFile } from "../longmemeval/fetch.ts";
import { LONGMEMEVAL_FILE, LONGMEMEVAL_REVISION } from "../longmemeval/source.ts";

export const PACKAGE_ROOT = fileURLToPath(new URL("../../", import.meta.url));

/** `FACTA_EVAL_CACHE`, else `packages/eval/.cache`, plus `longmemeval/<revision>`. */
export function datasetCacheDir(): string {
  const root = process.env["FACTA_EVAL_CACHE"] ?? join(PACKAGE_ROOT, ".cache");
  return join(root, "longmemeval", LONGMEMEVAL_REVISION);
}

export async function fetchDataset(): Promise<string> {
  return ensureVerifiedFile(LONGMEMEVAL_FILE, datasetCacheDir());
}

/** GITHUB_SHA, else `git rev-parse HEAD`, else null. */
export function resolveGitSha(): string | null {
  const fromEnv = process.env["GITHUB_SHA"];
  if (fromEnv !== undefined && fromEnv !== "") return fromEnv;
  try {
    return execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return null;
  }
}

export function parseIntegerFlag(name: string, value: string): number {
  if (!/^\d+$/.test(value)) throw new Error(`--${name} must be a non-negative integer, got ${JSON.stringify(value)}`);
  return Number(value);
}
