import { execFileSync } from "node:child_process";
import os from "node:os";
import type { BenchReport } from "../bench/report.ts";

/** Hardware and runtime facts only. Never the host name, user name or any path. */
export function readEnvironment(env: NodeJS.ProcessEnv): BenchReport["environment"] {
  return {
    platform: os.platform(),
    arch: os.arch(),
    cpuModel: os.cpus()[0]?.model ?? "unknown",
    cpuCount: os.cpus().length,
    totalMemoryBytes: os.totalmem(),
    node: process.version,
    runnerOs: env["RUNNER_OS"] ?? null,
  };
}

/** GITHUB_SHA, else `git rev-parse HEAD`, else null. */
export function readGitSha(env: NodeJS.ProcessEnv): string | null {
  const fromEnv = env["GITHUB_SHA"];
  if (fromEnv !== undefined && fromEnv !== "") return fromEnv;
  try {
    return execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return null;
  }
}
