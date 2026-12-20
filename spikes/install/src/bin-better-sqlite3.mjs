#!/usr/bin/env node
import { runMain } from "./checks.mjs";
import driver from "./drivers/better-sqlite3.mjs";

await runMain(driver);
