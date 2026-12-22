import type { DatasetFile } from "./fetch.ts";

export const LONGMEMEVAL_DATASET_NAME = "longmemeval_s_cleaned" as const;

/** Pinned Hugging Face revision of xiaowu0162/longmemeval-cleaned. Changing it resets the baseline (#19). */
export const LONGMEMEVAL_REVISION = "98d7416c24c778c2fee6e6f3006e7a073259d48f";

const FILE_NAME = "longmemeval_s_cleaned.json";

export const LONGMEMEVAL_FILE: DatasetFile = {
  url: `https://huggingface.co/datasets/xiaowu0162/longmemeval-cleaned/resolve/${LONGMEMEVAL_REVISION}/${FILE_NAME}`,
  fileName: FILE_NAME,
  bytes: 277_383_467,
  sha256: "d6f21ea9d60a0d56f34a05b609c79c88a451d2ae03597821ea3d5a9678c3a442",
};
