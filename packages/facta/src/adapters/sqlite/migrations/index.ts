import type { Migration } from "../migrate.ts";
import { initial } from "./0001-initial.ts";
import { extractionJobs } from "./0002-extraction-jobs.ts";
import { sync } from "./0003-sync.ts";
import { retention } from "./0004-retention.ts";
import { syncIgnored } from "./0005-sync-ignored.ts";

export const MIGRATIONS: readonly Migration[] = [initial, extractionJobs, sync, retention, syncIgnored];
