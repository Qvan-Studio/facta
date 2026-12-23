import { percentile } from "../bench/percentile.ts";
import type { Percentiles } from "./report.ts";
import { NEAR_WINDOW } from "./starting.ts";

const DECIMALS = 1e6;
const FLOAT_NOISE = 1e-12;

/** from..to inclusive, without the float drift of repeated addition. */
export function gridRange(from: number, to: number, step: number): number[] {
  const steps = Math.round((to - from) / step);
  return Array.from({ length: steps + 1 }, (_, i) => Math.round((from + i * step) * DECIMALS) / DECIMALS);
}

export function percentiles(values: readonly number[]): Percentiles {
  const at = (p: number) => percentile(values, p);
  return { p1: at(1), p5: at(5), p25: at(25), p50: at(50), p75: at(75), p95: at(95), p99: at(99) };
}

/** Counts per [edges[i], edges[i + 1]); values outside the edges go to the first or last bin. */
export function histogram(values: readonly number[], edges: readonly number[]): number[] {
  const last = edges.length - 2;
  const bins = values.map((v) => {
    const above = edges.findIndex((edge) => v < edge);
    return above === -1 ? last : Math.max(0, above - 1);
  });
  return Array.from({ length: last + 1 }, (_, i) => bins.filter((bin) => bin === i).length);
}

export function countNear(values: readonly number[], threshold: number): number {
  return values.filter((v) => Math.abs(v - threshold) <= NEAR_WINDOW + FLOAT_NOISE).length;
}

export function dot(a: Float32Array, b: Float32Array): number {
  return a.reduce((sum, x, i) => sum + x * (b[i] ?? 0), 0);
}
