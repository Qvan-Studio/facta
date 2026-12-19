// Entry for `bun build --compile` (see scripts/build-bun.mjs).
import { preloaded } from "./bun-preload.mjs";
import { runMain } from "./checks.mjs";
import driver from "./drivers/bun-sqlite.mjs";

await runMain({ ...driver, meta: { ...driver.meta, preloaded } });
