import { readFile } from "node:fs/promises";
import { rawDatasetSchema, type RawInstance } from "./raw-schema.ts";

/** Reads the raw LongMemEval file and validates the fields the eval uses; the file is external input. */
export async function loadRawInstances(path: string): Promise<RawInstance[]> {
  const text = await readFile(path, "utf8");
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (error) {
    throw new Error(`${path} is not valid JSON: ${(error as Error).message}`);
  }
  const parsed = rawDatasetSchema.safeParse(json);
  if (!parsed.success) throw new Error(`${path} does not match the LongMemEval format: ${parsed.error.message}`);
  return parsed.data;
}
