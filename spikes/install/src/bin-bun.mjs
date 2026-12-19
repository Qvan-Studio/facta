// Entry for `bun build --compile`.
import { runMain } from "./checks.mjs";
import driver from "./drivers/bun-sqlite.mjs";

await runMain(driver);
