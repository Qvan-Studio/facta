// Renders every result-*.json in a directory as a Markdown table.
//   node summary.mjs <results-dir>   (writes to $GITHUB_STEP_SUMMARY when set, else to stdout)
import fs from "node:fs";
import path from "node:path";

const CHECKS = ["open", "fts5", "vec_load", "vec_knn", "model_load", "embed"];
const ERROR_CELL_CHARS = 160;

const cell = (text) => String(text ?? "").replace(/\r?\n/g, " ").replace(/\|/g, "\\|");
const mb = (bytes) => (bytes === undefined ? "?" : (bytes / 1e6).toFixed(0));

function checkCell(check) {
  if (!check) return "missing";
  if (check.ok) return `ok ${check.ms}ms`;
  return `FAIL ${check.ms}ms: ${(check.error ?? "").slice(0, ERROR_CELL_CHARS)}`;
}

export function renderRow(r) {
  const m = r.matrix ?? {};
  const versions = r.versions ?? {};
  const failedChecks = CHECKS.filter((n) => !r.checks?.[n]?.ok);
  const note = r.runError ?? (failedChecks.length > 0 ? r.installLogTail : undefined) ?? "";
  const cells = [
    r.candidate,
    m.os ?? "?",
    r.runtime?.bun ? `bun ${r.runtime.bun}` : (r.runtime?.node ?? "?"),
    m.npmMode ?? r.runtime?.npm ?? "-",
    m.variant ?? "",
    r.pass ? "pass" : "FAIL",
    r.install?.compiledFromSource ? "YES" : "no",
    ((r.install?.installMs ?? 0) / 1000).toFixed(1),
    mb(r.install?.installBytes),
    ...CHECKS.map((n) => checkCell(r.checks?.[n])),
    `sqlite ${versions.sqlite ?? "?"}, vec ${versions.vec ?? "?"}, transformers ${versions.transformers ?? "?"}, ort ${versions.onnxruntime ?? "?"}, sharp ${versions.sharp ?? "?"} (${versions.sharpPlatformPackage ?? "no platform pkg"})`,
    r.meta?.modelCacheWarm === false ? "model cache cold" : "",
    note.slice(-ERROR_CELL_CHARS * 2),
  ];
  return `| ${cells.map(cell).join(" | ")} |`;
}

export function renderTable(results) {
  const header = [
    "Candidate", "Runner", "Runtime", "npm", "Variant", "Pass", "Compiled", "Install s", "Install MB",
    ...CHECKS, "Versions", "Model cache", "Error",
  ];
  const sorted = [...results].sort((a, b) => String(a.label).localeCompare(String(b.label)));
  return [
    `| ${header.join(" | ")} |`,
    `|${header.map(() => "---").join("|")}|`,
    ...sorted.map(renderRow),
  ].join("\n");
}

function main() {
  const dir = process.argv[2];
  const files = fs.readdirSync(dir).filter((f) => f.endsWith(".json")).sort();
  const results = files.map((f) => JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")));
  const failed = results.filter((r) => !r.pass).length;
  const markdown = `## Install spike results\n\n${results.length} results, ${failed} not passing.\n\n${renderTable(results)}\n`;
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, markdown);
  else console.log(markdown);
  if (results.length === 0) {
    console.error("no result files found: every job died before producing a result");
    process.exit(1);
  }
}

import { fileURLToPath } from "node:url";
if (process.argv[1] === fileURLToPath(import.meta.url)) main();
