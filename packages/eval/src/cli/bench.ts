import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { BENCH_BACKENDS, BENCH_EMBEDDERS } from "../bench/backends/index.ts";
import { BENCH_CORPUS_SIZE, BENCH_DIMS, BENCH_NOW, BENCH_SEED } from "../bench/budgets.ts";
import { generateCorpus } from "../bench/corpus.ts";
import { buildReport, evaluateBudgets, renderMarkdown } from "../bench/report.ts";
import { BenchHarnessError, benchEmbed, benchSearch } from "../bench/run-bench.ts";
import { appendSummary } from "../report-io.ts";
import { readEnvironment, readGitSha } from "./bench-env.ts";

const OUT_DIR = fileURLToPath(new URL("../../out/", import.meta.url));

function parseInteger(name: string, value: string | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0) throw new BenchHarnessError(`--${name} must be a positive integer`);
  return n;
}

function pick<T>(kind: string, registry: Readonly<Record<string, T>>, name: string): T {
  const found = Object.hasOwn(registry, name) ? registry[name] : undefined;
  if (found === undefined) {
    throw new BenchHarnessError(`unknown ${kind} "${name}"; known: ${Object.keys(registry).join(", ")}`);
  }
  return found;
}

async function main(): Promise<number> {
  const { values } = parseArgs({
    options: {
      backend: { type: "string", default: "brute-force" },
      embedder: { type: "string", default: "hashing" },
      size: { type: "string" },
      seed: { type: "string" },
      out: { type: "string" },
      "summary-file": { type: "string" },
      enforce: { type: "boolean", default: false },
    },
    strict: true,
  });
  const options = {
    size: parseInteger("size", values.size, BENCH_CORPUS_SIZE),
    seed: parseInteger("seed", values.seed, BENCH_SEED),
    dims: BENCH_DIMS,
    now: BENCH_NOW,
  };
  const backend = await pick("backend", BENCH_BACKENDS, values.backend)();
  const embedder = await pick("embedder", BENCH_EMBEDDERS, values.embedder)();

  const corpus = generateCorpus(options);
  // Sequential on purpose: never run the two benches concurrently.
  const search = await benchSearch(backend, corpus);
  const embed = await benchEmbed(embedder, corpus);
  const report = buildReport({
    createdAt: new Date().toISOString(),
    gitSha: readGitSha(process.env),
    environment: readEnvironment(process.env),
    options,
    corpus,
    search,
    embed,
  });

  const outPath = values.out ?? path.join(OUT_DIR, `bench-${backend.name}-${embedder.name}.json`);
  mkdirSync(path.dirname(outPath), { recursive: true });
  writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`);
  const markdown = renderMarkdown(report);
  console.log(markdown);
  console.log(`report: ${path.relative(process.cwd(), outPath) || outPath}`);
  if (values["summary-file"] !== undefined) appendSummary(values["summary-file"], markdown);

  const verdict = evaluateBudgets(report);
  if (!verdict.ok) {
    for (const failure of verdict.failures) console.error(`over budget: ${failure}`);
    if (values.enforce) return 1;
  }
  return 0;
}

main().then(
  (code) => process.exit(code),
  (error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  },
);
