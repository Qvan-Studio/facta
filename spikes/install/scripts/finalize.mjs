// Turns the raw output of one candidate run into one final result JSON, even when the run died
// before printing anything. Never exits non-zero for a failed run: the result file records it and
// scripts/gate.mjs decides the job status after the artifact is uploaded.
//
//   node finalize.mjs --candidate X --label L --out result.json --stdout f --log f --exit-code N \
//     [--t0 ms --t1 ms | --install-ms ms] [--size-dir D] [--npm-version V] [--artifact-bytes N] \
//     [--meta key=value ...]
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readPackageVersion, readSharpPlatformPackage } from "../src/pkg-info.mjs";
import { looksCompiledFromSource } from "./gyp-detect.mjs";

const CHECK_NAMES = ["open", "fts5", "vec_load", "vec_knn", "model_load", "embed"];
const ERROR_TAIL_CHARS = 1500;

function parseArgs(argv) {
  const args = { meta: {} };
  for (let i = 0; i < argv.length; i += 2) {
    const key = argv[i].replace(/^--/, "");
    if (key === "meta") {
      const [k, ...rest] = argv[i + 1].split("=");
      args.meta[k] = rest.join("=");
    } else args[key] = argv[i + 1];
  }
  return args;
}

function readText(file) {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return "";
  }
}

/** The last stdout line that parses as a SpikeResult, or undefined. */
function parseResult(stdout) {
  for (const line of stdout.split("\n").reverse()) {
    if (!line.startsWith("{")) continue;
    try {
      const parsed = JSON.parse(line);
      if (parsed && typeof parsed === "object" && parsed.checks) return parsed;
    } catch {
      // keep looking
    }
  }
  return undefined;
}

function dirBytes(dir) {
  let total = 0;
  const stack = [dir];
  while (stack.length > 0) {
    const current = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else {
        try {
          total += fs.lstatSync(full).size;
        } catch {
          // a file that vanished mid-scan does not matter
        }
      }
    }
  }
  return total;
}

/** node_modules directories under sizeDir: sizeDir/node_modules and sizeDir/*\/node_modules (npx cache). */
function moduleDirs(sizeDir) {
  if (!sizeDir) return [];
  const dirs = [path.join(sizeDir, "node_modules")];
  try {
    for (const entry of fs.readdirSync(sizeDir, { withFileTypes: true })) {
      if (entry.isDirectory()) dirs.push(path.join(sizeDir, entry.name, "node_modules"));
    }
  } catch {
    // no such dir: the install never happened
  }
  return dirs;
}

// Config-deprecation warnings from a developer's own npmrc are noise, not the failure.
const NOISE_LINE = /^npm warn Unknown (user|project|env) config/;

function errorTail(...texts) {
  const lines = texts.filter(Boolean).join("\n").split("\n");
  const joined = lines.filter((line) => !NOISE_LINE.test(line)).join("\n").trim();
  return joined.slice(-ERROR_TAIL_CHARS) || "no output";
}

function main() {
  const a = parseArgs(process.argv.slice(2));
  const stdout = readText(a.stdout);
  const log = readText(a.log);
  const exitCode = Number(a["exit-code"] ?? 1);
  const parsed = parseResult(stdout);
  const dirs = moduleDirs(a["size-dir"]);
  const platform = process.platform;
  const arch = process.arch;

  const checks = parsed
    ? parsed.checks
    : Object.fromEntries(CHECK_NAMES.map((n) => [n, { ok: false, ms: 0, error: "not run: the install or startup failed, see runError" }]));

  const allOk = CHECK_NAMES.every((n) => checks[n]?.ok === true);
  // The bins exit 0 when every check passed and 1 when one failed. Any other code means the process
  // died after printing its result (e.g. a native library crashing at exit), which is not a pass.
  const expectedExitCode = allOk ? 0 : 1;
  let reason;
  if (!parsed) reason = `no result JSON printed (exit code ${exitCode}): ${errorTail(log, stdout)}`;
  else if (exitCode !== expectedExitCode) {
    reason = `exited with code ${exitCode} after printing its result (expected ${expectedExitCode}): ${errorTail(log)}`;
  }

  const installMs =
    a["install-ms"] !== undefined
      ? Number(a["install-ms"])
      : parsed?.meta?.startedAtMs !== undefined
        ? parsed.meta.startedAtMs - Number(a.t0)
        : Number(a.t1) - Number(a.t0);

  const versions = { ...(parsed?.versions ?? {}) };
  versions.onnxruntime ??= readPackageVersion(dirs, "onnxruntime-node");
  versions.transformers ??= readPackageVersion(dirs, "@huggingface/transformers");
  versions.sharp ??= readPackageVersion(dirs, "sharp");
  versions.sharpPlatformPackage ??= readSharpPlatformPackage(dirs, platform, arch);

  const compiledFromSource = looksCompiledFromSource(log);
  const result = {
    candidate: a.candidate,
    label: a.label,
    matrix: a.meta,
    pass: reason === undefined && allOk && !compiledFromSource,
    exitCode,
    runtime: { platform, arch, node: process.versions.node, ...(parsed?.runtime ?? {}), npm: a["npm-version"] },
    versions,
    checks,
    install: {
      installMs,
      compiledFromSource,
      installBytes: a["size-dir"] ? dirBytes(a["size-dir"]) : undefined,
      artifactBytes: a["artifact-bytes"] ? Number(a["artifact-bytes"]) : undefined,
    },
    meta: parsed?.meta,
    runError: reason,
    // Install output is where the failure explanation lives when a check fails because of it.
    installLogTail: parsed && allOk ? undefined : errorTail(log),
  };
  fs.mkdirSync(path.dirname(path.resolve(a.out)), { recursive: true });
  fs.writeFileSync(a.out, `${JSON.stringify(result)}\n`);
  console.log(JSON.stringify(result));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
