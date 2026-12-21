import { readFileSync } from "node:fs";
import { homePath } from "../home/paths.ts";
import { schema } from "../core/a.ts";

export const framing = { readFileSync, homePath, schema };
