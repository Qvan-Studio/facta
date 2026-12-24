#!/usr/bin/env node
// Chosen before anything loads: a hook runs on every prompt, from one bundled file.
const [command, ...rest] = process.argv.slice(2);
if (command === "hook") {
  const { main } = await import("../dist/hook-bundle.js");
  process.exit(await main(rest));
}
const { main } = await import("../dist/cli/main.js");
process.exit(await main(process.argv.slice(2)));
