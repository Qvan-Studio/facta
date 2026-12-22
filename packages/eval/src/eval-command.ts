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
  return runEval(backend, dataset, deps.meta, {
    perQuery: options.perQuery,
    gitSha: deps.gitSha,
    deriveMs: deps.deriveMs,
    ...(split === undefined ? {} : { split }),
  });
}

/** Writes the report and the summary. Done before any baseline step can fail, so CI keeps both. */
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

async function writeBaseline(path: string, options: EvalCommandOptions, deps: EvalCommandDeps): Promise<number> {
  const backend = await deps.createBackend();
  const { shared, release } = keepLoaded(backend);
  try {
    const test = await runSplit("test", shared, options, deps);
    await publish(test, options.outPath, options, deps);
    const dev = await runSplit("dev", shared, options, deps);
    await publish(dev, options.outPath.replace(/(\.json)?$/, "-dev.json"), options, deps);
    await writeFile(path, `${JSON.stringify(toBaseline(test, dev, fingerprintOf(backend)), null, 2)}\n`, "utf8");
    deps.log(`Baseline written to ${path}`);
    return 0;
  } finally {
    await release();
  }
}

async function checkAgainst(path: string, report: EvalReport, fingerprint: string, options: EvalCommandOptions, deps: EvalCommandDeps): Promise<number> {
  const baseline = baselineSchema.parse(JSON.parse(await readFile(path, "utf8")));
  const comparison = compareToBaseline(report, baseline, fingerprint);
  const table = renderComparison(comparison);
  deps.log(table);
  if (options.summaryFile !== undefined) appendSummary(options.summaryFile, table);
  return comparison.ok ? 0 : 1;
}

/** Returns the exit code. */
export async function runEvalCommand(options: EvalCommandOptions, deps: EvalCommandDeps): Promise<number> {
  checkBaselineFlags(options);
  if (options.writeBaseline !== undefined) return writeBaseline(options.writeBaseline, options, deps);
  const backend = await deps.createBackend();
  const report = await runSplit(options.split, backend, options, deps);
  await publish(report, options.outPath, options, deps);
  if (options.checkBaseline === undefined) return 0;
  return checkAgainst(options.checkBaseline, report, fingerprintOf(backend), options, deps);
}
