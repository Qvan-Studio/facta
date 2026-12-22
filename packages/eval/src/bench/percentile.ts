export interface LatencyStats {
  readonly p50Ms: number;
  readonly p95Ms: number;
  readonly p99Ms: number;
  readonly maxMs: number;
  readonly samples: number;
}

/** Nearest-rank percentile of an ascending-sortable sample. Throws on empty input. */
export function percentile(samples: readonly number[], p: number): number {
  if (samples.length === 0) throw new Error("percentile of an empty sample");
  const sorted = [...samples].sort((a, b) => a - b);
  return pickRank(sorted, p);
}

function pickRank(sortedAscending: readonly number[], p: number): number {
  const n = sortedAscending.length;
  const index = Math.min(n - 1, Math.max(0, Math.ceil((p / 100) * n) - 1));
  return sortedAscending[index] as number;
}

export function summarizeLatencies(samplesMs: readonly number[]): LatencyStats {
  if (samplesMs.length === 0) throw new Error("cannot summarize an empty sample");
  const sorted = [...samplesMs].sort((a, b) => a - b);
  return {
    p50Ms: pickRank(sorted, 50),
    p95Ms: pickRank(sorted, 95),
    p99Ms: pickRank(sorted, 99),
    maxMs: sorted[sorted.length - 1] as number,
    samples: sorted.length,
  };
}
