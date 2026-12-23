import type { EvalStack } from "@qvan-studio/facta/eval";
import type { EvalDataset } from "../backend.ts";
import { createBm25Backend } from "../backends/bm25.ts";
import type { DatasetMeta } from "../report.ts";
import { runEval } from "../run.ts";
import { createTempStack, type OpenEvalStack } from "../shared/temp-stack.ts";
import { selectSplit, SPLIT_VERSION } from "../split.ts";
import type { CalibrationStep } from "./args.ts";
import { loadDevData } from "./dev-data.ts";
import { splitPairs, type Pair } from "./pair-set.ts";
import { pairsSection, scorePairs } from "./pairs.ts";
import type { CalibrationReport } from "./report.ts";
import { NEAR_WINDOW } from "./starting.ts";
import { comparedMetrics, floorAndRanking, promptStep, queryInstructionStep } from "./steps.ts";

export type { CalibrationStep } from "./args.ts";

export interface CalibrationInput {
  readonly openStack: OpenEvalStack;
  readonly dataset: EvalDataset; // every query; only the dev half is read
  readonly meta: DatasetMeta;
  readonly pairs: readonly Pair[];
  readonly pairsSha256: string;
  readonly gitSha: string | null;
  readonly log?: (line: string) => void;
}

/** Step 1: independent of the memories. */
async function pairStep(stack: EvalStack, input: CalibrationInput) {
  const { dev, test } = splitPairs(input.pairs);
  const embed = (texts: readonly string[]) => stack.embed(texts);
  return pairsSection(await scorePairs(embed, dev), await scorePairs(embed, test), input.pairsSha256);
}

async function bm25Metrics(dataset: EvalDataset, meta: DatasetMeta) {
  return (await runEval(createBm25Backend(), dataset, meta)).metrics;
}

async function fullSections(stack: EvalStack, input: CalibrationInput, dev: EvalDataset) {
  const log = input.log ?? (() => {});
  const pairs = await pairStep(stack, input);
  log("pairs done; loading the memories");
  const data = await loadDevData(stack, dev);
  log("memories loaded, dev queries read");
  const { minVector, ranking, tuning } = await floorAndRanking(stack, data);
  log("floor and ranking done");
  const prompt = await promptStep(stack, data);
  const queryInstruction = await queryInstructionStep(stack, data, tuning);
  return {
    pairs: pairs.section,
    minVector: minVector.section,
    ranking,
    prompt: prompt.section,
    queryInstruction,
    devMetrics: { ...comparedMetrics(data, tuning), bm25: await bm25Metrics(dev, input.meta) },
    nearThreshold: { window: NEAR_WINDOW, ...pairs.near, minVector: minVector.near, ...prompt.near },
  };
}

/** A single step runs what it depends on, and records only that. */
async function oneStep(step: CalibrationStep, stack: EvalStack, input: CalibrationInput, dev: EvalDataset) {
  if (step === "pairs") return { pairs: (await pairStep(stack, input)).section };
  const data = await loadDevData(stack, dev);
  if (step === "prompt") return { prompt: (await promptStep(stack, data)).section };
  const { minVector, ranking, tuning } = await floorAndRanking(stack, data);
  if (step === "min-vector") return { minVector: minVector.section };
  if (step === "ranking") return { minVector: minVector.section, ranking };
  return { minVector: minVector.section, ranking, queryInstruction: await queryInstructionStep(stack, data, tuning) };
}

export async function runCalibration(step: CalibrationStep, input: CalibrationInput): Promise<Partial<CalibrationReport>> {
  const { dataset: dev } = selectSplit(input.dataset, "dev");
  const temp = createTempStack(input.openStack);
  try {
    return await temp.load(async (stack) => ({
      schema: "facta-calibration/v1" as const,
      createdAt: new Date().toISOString(),
      gitSha: input.gitSha,
      embedderFingerprint: stack.fingerprint,
      dataset: { derivedSha256: input.meta.derivedSha256, split: SPLIT_VERSION as "v1", devQueries: dev.queries.length },
      ...(step === "all" ? await fullSections(stack, input, dev) : await oneStep(step, stack, input, dev)),
    }));
  } finally {
    await temp.close();
  }
}
