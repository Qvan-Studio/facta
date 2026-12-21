import type * as fc from "fast-check";

const DEFAULT_RUNS = 100;
const PROPERTY_PROFILE_RUNS = 1_000;

function positiveInt(name: string, raw: string): number {
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) throw new Error(`${name} must be a positive integer, got "${raw}"`);
  return n;
}

function integer(name: string, raw: string): number {
  const n = Number(raw);
  if (!Number.isInteger(n)) throw new Error(`${name} must be an integer, got "${raw}"`);
  return n;
}

/**
 * fast-check parameters for the property tests. Run count: FC_NUM_RUNS if set, else 1,000 when
 * FC_PROFILE=property (`bun run test:property`), else `defaultRuns` (100; `bun run test`). A failure prints the
 * seed and path; FC_SEED=<seed> FC_PATH=<path> replays the shrunk counterexample.
 */
export function fcParams(
  env: Readonly<Record<string, string | undefined>> = process.env,
  defaultRuns = DEFAULT_RUNS,
): fc.Parameters<unknown> {
  const runs = env["FC_NUM_RUNS"];
  const numRuns =
    runs !== undefined && runs !== ""
      ? positiveInt("FC_NUM_RUNS", runs)
      : env["FC_PROFILE"] === "property"
        ? PROPERTY_PROFILE_RUNS
        : defaultRuns;
  const seed = env["FC_SEED"];
  const path = env["FC_PATH"];
  return {
    numRuns,
    verbose: 1,
    ...(seed !== undefined && seed !== "" ? { seed: integer("FC_SEED", seed) } : {}),
    ...(path !== undefined && path !== "" ? { path } : {}),
  };
}
