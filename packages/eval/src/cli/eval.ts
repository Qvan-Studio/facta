import { join } from "node:path";
import { parseArgs } from "node:util";
import { BACKENDS } from "../backends/index.ts";
import { buildEvalDataset, DEFAULT_SEED, TARGET_SIZE } from "../longmemeval/derive.ts";
import { loadRawInstances } from "../longmemeval/load.ts";
import { LONGMEMEVAL_DATASET_NAME, LONGMEMEVAL_FILE, LONGMEMEVAL_REVISION } from "../longmemeval/source.ts";
import { checkBaselineFlags, runEvalCommand } from "../eval-command.ts";
import { selectSplit } from "../split.ts";
import { readEnvironment } from "./bench-env.ts";
import { fetchDataset, PACKAGE_ROOT, parseIntegerFlag, resolveGitSha } from "./common.ts";

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      backend: { type: "string", default: "bm25" },
      seed: { type: "string" },
      size: { type: "string" },
      out: { type: "string" },
      "per-query": { type: "boolean", default: false },
      split: { type: "string", default: "all" },
      "summary-file": { type: "string" },
      "check-baseline": { type: "string" },
      "write-baseline": { type: "string" },
    },
    strict: true,
    allowPositionals: false,
  });
  const backendName = values.backend ?? "bm25";
  const createBackend = Object.hasOwn(BACKENDS, backendName) ? BACKENDS[backendName] : undefined;
  if (createBackend === undefined) {
    throw new Error(`Unknown backend ${JSON.stringify(backendName)}; available: ${Object.keys(BACKENDS).join(", ")}`);
  }
  const seed = values.seed === undefined ? DEFAULT_SEED : parseIntegerFlag("seed", values.seed);
  const size = values.size === undefined ? TARGET_SIZE : parseIntegerFlag("size", values.size);
  const flags = {
    split: values.split,
    ...(values["summary-file"] === undefined ? {} : { summaryFile: values["summary-file"] }),
    ...(values["check-baseline"] === undefined ? {} : { checkBaseline: values["check-baseline"] }),
    ...(values["write-baseline"] === undefined ? {} : { writeBaseline: values["write-baseline"] }),
  };
  checkBaselineFlags(flags); // before the download and the derivation

  const filePath = await fetchDataset();
  const deriveStart = performance.now();
  const derived = buildEvalDataset(await loadRawInstances(filePath), { seed, targetSize: size });
  const deriveMs = performance.now() - deriveStart;
  selectSplit(derived.dataset, values.split); // reject an unknown split before loading the backend

  process.exitCode = await runEvalCommand(
    { ...flags, perQuery: values["per-query"] === true, outPath: values.out ?? join(PACKAGE_ROOT, "out", `eval-${backendName}.json`) },
    {
      createBackend,
      dataset: derived.dataset,
      meta: {
        name: LONGMEMEVAL_DATASET_NAME,
        revision: LONGMEMEVAL_REVISION,
        fileSha256: LONGMEMEVAL_FILE.sha256, // verified by fetchDataset
        derivedSha256: derived.derivedSha256,
        seed,
        memories: derived.dataset.memories.length,
        evidenceMemories: derived.evidenceMemories,
        queries: derived.dataset.queries.length,
        excludedAbstention: derived.excludedAbstention,
      },
      gitSha: resolveGitSha(),
      environment: readEnvironment(process.env),
      deriveMs,
      log: (line) => console.log(line),
    },
  );
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
