import { fetchDataset } from "./common.ts";

try {
  const path = await fetchDataset();
  console.log(`LongMemEval dataset verified at ${path}`);
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
