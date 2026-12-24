#!/usr/bin/env node
import { runRelayCli } from "./cli.ts";

process.exit(await runRelayCli(process.argv.slice(2), process.env));
