import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { EvalReport } from "./report.ts";

/** Writes pretty JSON (2 spaces, trailing newline), creating the parent directory. */
export async function writeReport(report: EvalReport, path: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify(report, null, 2)}\n`, "utf8");
}
