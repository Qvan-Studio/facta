import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { parseIntegerFlag } from "../cli/common.ts";
import { TARGET_SIZE } from "../longmemeval/derive.ts";

export const CALIBRATION_STEPS = ["pairs", "min-vector", "ranking", "prompt", "query-instruction", "all"] as const;
export type CalibrationStep = (typeof CALIBRATION_STEPS)[number];

const PACKAGE = fileURLToPath(new URL("../../", import.meta.url));
export const COMMITTED_PATH = join(PACKAGE, "calibration", "bge-base-en-v1.5-q8-4d6cd88.json");

export interface CalibrateArgs {
  readonly step: CalibrationStep;
  readonly size: number; // memories; less than the full 10,000 only to try the CLI
  readonly outPath: string;
}

const isStep = (value: string): value is CalibrationStep => (CALIBRATION_STEPS as readonly string[]).includes(value);

/** Only a full run of every step writes the committed file unless `--out` says otherwise. */
export function parseCalibrateArgs(argv: readonly string[]): CalibrateArgs {
  const { values } = parseArgs({
    args: [...argv],
    options: {
      step: { type: "string", default: "all" },
      split: { type: "string", default: "dev" },
      size: { type: "string" },
      out: { type: "string" },
    },
    strict: true,
    allowPositionals: false,
  });
  if (values.split !== "dev") throw new Error("calibration runs on the dev split only");
  const step = values.step;
  if (!isStep(step)) throw new Error(`--step must be one of ${CALIBRATION_STEPS.join(", ")}`);
  const size = values.size === undefined ? TARGET_SIZE : parseIntegerFlag("size", values.size);
  const full = step === "all" && size === TARGET_SIZE;
  return { step, size, outPath: values.out ?? (full ? COMMITTED_PATH : join(PACKAGE, "out", `calibrate-${step}.json`)) };
}
