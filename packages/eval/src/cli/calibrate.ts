import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { parseCalibrateArgs, type CalibrateArgs } from "../calibrate/args.ts";
import { parsePairs, PAIRS_PATH } from "../calibrate/pair-set.ts";
import { calibrationReportSchema, formatReport } from "../calibrate/report.ts";
import { runCalibration } from "../calibrate/run.ts";
import { buildEvalDataset, DEFAULT_SEED } from "../longmemeval/derive.ts";
import { loadRawInstances } from "../longmemeval/load.ts";
import { LONGMEMEVAL_DATASET_NAME, LONGMEMEVAL_FILE, LONGMEMEVAL_REVISION } from "../longmemeval/source.ts";
import { resolveModelsDir } from "../shared/models-dir.ts";
import type { OpenEvalStack } from "../shared/temp-stack.ts";
import { fetchDataset, resolveGitSha } from "./common.ts";

const openOnnxStack: OpenEvalStack = async (dbPath) => {
  const { createEvalStack } = await import("@qvan-studio/facta/eval");
  return createEvalStack({ dbPath, embedder: { kind: "onnx", modelsDir: resolveModelsDir() } });
};

async function calibrate({ step, size, outPath }: CalibrateArgs): Promise<void> {
  const pairsFile = await readFile(PAIRS_PATH);
  const filePath = await fetchDataset();
  const derived = buildEvalDataset(await loadRawInstances(filePath), { seed: DEFAULT_SEED, targetSize: size });
  const report = await runCalibration(step, {
    openStack: openOnnxStack,
    dataset: derived.dataset,
    meta: {
      name: LONGMEMEVAL_DATASET_NAME,
      revision: LONGMEMEVAL_REVISION,
      fileSha256: LONGMEMEVAL_FILE.sha256,
      derivedSha256: derived.derivedSha256,
      seed: DEFAULT_SEED,
      memories: derived.dataset.memories.length,
      evidenceMemories: derived.evidenceMemories,
      queries: derived.dataset.queries.length,
      excludedAbstention: derived.excludedAbstention,
    },
    pairs: parsePairs(pairsFile.toString("utf8")),
    pairsSha256: createHash("sha256").update(pairsFile).digest("hex"),
    gitSha: resolveGitSha(),
    log: (line) => console.error(line),
  });
  if (step === "all") calibrationReportSchema.parse(report);
  await mkdir(dirname(outPath), { recursive: true });
  await writeFile(outPath, formatReport(report), "utf8");
  console.log(`Calibration (${step}, ${size} memories) written to ${outPath}`);
}

async function main(): Promise<void> {
  let args: CalibrateArgs;
  try {
    args = parseCalibrateArgs(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 2;
    return;
  }
  await calibrate(args);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
