#!/usr/bin/env node
import { runMain } from "./checks.mjs";
import driver from "./drivers/node-sqlite.mjs";

await runMain(driver);
