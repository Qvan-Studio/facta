// Fails the job when a result did not pass, after the artifact has been uploaded.
//   node gate.mjs <result.json> [--expect-fail]
// --expect-fail: a failure is expected for this run (documented platform limit); report it as a
// notice and exit 0. An unexpected pass is also reported, so the expectation can be revisited.
import fs from "node:fs";

const [file, flag] = process.argv.slice(2);
const result = JSON.parse(fs.readFileSync(file, "utf8"));
const failing = Object.entries(result.checks)
  .filter(([, c]) => !c.ok)
  .map(([name]) => name);
const detail = result.runError ?? (failing.length ? `failing checks: ${failing.join(", ")}` : "compiled from source");

if (result.pass) {
  console.log(flag === "--expect-fail" ? `::notice::${result.label} passed although a failure was expected` : `${result.label}: pass`);
  process.exit(0);
}
if (flag === "--expect-fail") {
  console.log(`::notice::${result.label}: expected failure (${detail.split("\n")[0]})`);
  process.exit(0);
}
console.log(`::error::${result.label} failed: ${detail.split("\n")[0]}`);
process.exit(1);
