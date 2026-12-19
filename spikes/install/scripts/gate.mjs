// Fails the job when a result did not pass, after the artifact has been uploaded.
//   node gate.mjs <result.json> [--expect-fail check1,check2]
// --expect-fail names the checks that are allowed (expected) to fail for this run, because of a
// documented platform limit. The gate still exits 1 when a different check fails, when the run
// itself failed (build, install or startup: runError), or when anything was compiled from source.
// An expected check that passes is reported as a notice, so the expectation can be revisited.
import fs from "node:fs";

const [file, flag, names] = process.argv.slice(2);
const result = JSON.parse(fs.readFileSync(file, "utf8"));
const expected = flag === "--expect-fail" ? new Set((names ?? "").split(",").filter(Boolean)) : undefined;
if (flag === "--expect-fail" && expected.size === 0) {
  console.error("--expect-fail needs a comma-separated list of check names");
  process.exit(2);
}

const failing = Object.entries(result.checks)
  .filter(([, c]) => !c.ok)
  .map(([name]) => name);
const firstLine = (text) => String(text).split("\n")[0];
const fail = (reason) => {
  console.log(`::error::${result.label} failed: ${reason}`);
  process.exit(1);
};

if (result.runError) fail(firstLine(result.runError));
if (result.install?.compiledFromSource) fail("something was compiled from source");

if (!expected) {
  if (failing.length > 0) fail(`failing checks: ${failing.join(", ")}`);
  console.log(`${result.label}: pass`);
  process.exit(0);
}

const unexpected = failing.filter((name) => !expected.has(name));
if (unexpected.length > 0) fail(`unexpected failing checks: ${unexpected.join(", ")} (expected only: ${[...expected].join(", ")})`);
const unexpectedPass = [...expected].filter((name) => !failing.includes(name));
if (unexpectedPass.length > 0) console.log(`::notice::${result.label}: expected to fail but passed: ${unexpectedPass.join(", ")}`);
console.log(`::notice::${result.label}: expected failures only (${failing.join(", ") || "none"})`);
