import { appendFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { EvalReport } from "./report.ts";

/** Writes pretty JSON (2 spaces, trailing newline), creating the parent directory. */
export async function writeReport(report: EvalReport, path: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify(report, null, 2)}\n`, "utf8");
}

/** Appends a Markdown block to a file such as GitHub's step summary. */
export function appendSummary(path: string, markdown: string): void {
  appendFileSync(path, `${markdown}\n`);
}
