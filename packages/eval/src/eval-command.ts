import { readFile, writeFile } from "node:fs/promises";
import type { EvalBackend, EvalDataset } from "./backend.ts";
import { baselineSchema, compareToBaseline, renderComparison, toBaseline } from "./baseline.ts";
import { appendSummary, writeReport } from "./report-io.ts";
import { renderMarkdown, type DatasetMeta, type EvalReport } from "./report.ts";
import { runEval } from "./run.ts";
import { selectSplit } from "./split.ts";

export interface EvalCommandOptions {
  readonly split: string;
  readonly outPath: string;
  readonly perQuery: boolean;
  readonly summaryFile?: string;
  readonly checkBaseline?: string;
  readonly writeBaseline?: string;
}

export interface EvalCommandDeps {
  readonly createBackend: () => Promise<EvalBackend>;
  readonly dataset: EvalDataset; // every query; the split is selected here
  readonly meta: DatasetMeta;
  readonly gitSha: string | null;
  readonly environment: NonNullable<EvalReport["environment"]>;
  readonly deriveMs: number;
  readonly log: (line: string) => void;
}

/** A baseline is recorded and checked on the test split only. */
export function checkBaselineFlags({ split, checkBaseline, writeBaseline }: Omit<EvalCommandOptions, "outPath" | "perQuery">): void {
  if (checkBaseline !== undefined && writeBaseline !== undefined) {
    throw new Error("--check-baseline and --write-baseline cannot be used together");
  }
  if ((checkBaseline !== undefined || writeBaseline !== undefined) && split !== "test") {
    throw new Error("--check-baseline and --write-baseline need --split test");
  }
}

async function runSplit(name: string, backend: EvalBackend, options: EvalCommandOptions, deps: EvalCommandDeps): Promise<EvalReport> {
  const { dataset, split } = selectSplit(deps.dataset, name);
  // A baseline records and compares the score of every test question, so it needs them unasked.
  const baselineRun = options.checkBaseline !== undefined || options.writeBaseline !== undefined;
  return runEval(backend, dataset, deps.meta, {
    perQuery: options.perQuery || baselineRun,
    gitSha: deps.gitSha,
    environment: deps.environment,
    deriveMs: deps.deriveMs,
    ...(split === undefined ? {} : { split }),
  });
}

interface Run {
  readonly backend: EvalBackend;
  readonly shared: EvalBackend;
  readonly release: () => Promise<void>;
}

/** Writes the report and the summary. */
async function publish(report: EvalReport, path: string, options: EvalCommandOptions, deps: EvalCommandDeps): Promise<void> {
  await writeReport(report, path);
  const markdown = renderMarkdown(report);
  deps.log(markdown);
  deps.log(`Report written to ${path}`);
  if (options.summaryFile !== undefined) appendSummary(options.summaryFile, markdown);
}

/** One load for several runs: `close` is held back until `release`. */
function keepLoaded(backend: EvalBackend): { readonly shared: EvalBackend; readonly release: () => Promise<void> } {
  let loaded: ReturnType<EvalBackend["bulkLoad"]> | null = null;
  const shared: EvalBackend = {
    name: backend.name,
    bulkLoad: (memories) => (loaded ??= backend.bulkLoad(memories)),
    search: (query, k) => backend.search(query, k),
    close: async () => {},
  };
  return { shared, release: () => backend.close() };
}

function fingerprintOf(backend: EvalBackend): string {
  if (backend.fingerprint === undefined) {
    throw new Error(`Backend ${backend.name} has no embedder fingerprint, so it has no baseline`);
  }
  return backend.fingerprint;
}

/** Runs the dev split on the same load and writes the baseline of this run to `path`. */
async function recordBaseline(path: string, test: EvalReport, run: Run, options: EvalCommandOptions, deps: EvalCommandDeps) {
  const dev = await runSplit("dev", run.shared, options, deps);
  await publish(dev, options.outPath.replace(/(\.json)?$/, "-dev.json"), options, deps);
  await writeFile(path, `${JSON.stringify(toBaseline(test, dev, fingerprintOf(run.backend)), null, 2)}\n`, "utf8");
  deps.log(`Baseline written to ${path}`);
}

function say(text: string, options: EvalCommandOptions, deps: EvalCommandDeps): void {
  deps.log(text);
  if (options.summaryFile !== undefined) appendSummary(options.summaryFile, text);
}

async function readIfPresent(path: string): Promise<string | null> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

/** Without a baseline the gate fails, but leaves what this machine would record (CI uploads it). */
async function checkAgainst(path: string, report: EvalReport, run: Run, options: EvalCommandOptions, deps: EvalCommandDeps): Promise<number> {
  const stored = await readIfPresent(path);
  if (stored === null) {
    const candidate = options.outPath.replace(/(\.json)?$/, "-baseline.json");
    await recordBaseline(candidate, report, run, options, deps);
    say(`No baseline at ${path}, so nothing was compared. This run's baseline is in ${candidate}; record it on the CI runner (packages/eval/README.md).`, options, deps);
    return 1;
  }
  const comparison = compareToBaseline(report, baselineSchema.parse(JSON.parse(stored)), fingerprintOf(run.backend));
  say(renderComparison(comparison), options, deps);
  return comparison.ok ? 0 : 1;
}

/** Returns the exit code. The report is written before any baseline step can fail. */
export async function runEvalCommand(options: EvalCommandOptions, deps: EvalCommandDeps): Promise<number> {
  checkBaselineFlags(options);
  const backend = await deps.createBackend();
  const run: Run = { backend, ...keepLoaded(backend) };
  try {
    const report = await runSplit(options.split, run.shared, options, deps);
    await publish(report, options.outPath, options, deps);
    if (options.writeBaseline !== undefined) await recordBaseline(options.writeBaseline, report, run, options, deps);
    if (options.checkBaseline === undefined) return 0;
    return await checkAgainst(options.checkBaseline, report, run, options, deps);
  } finally {
    await run.release();
  }
}
