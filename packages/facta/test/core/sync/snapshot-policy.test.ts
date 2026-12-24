import { describe, expect, it } from "vitest";
import {
  chooseSnapshot,
  RESYNC_GAP_MS,
  shouldBootstrap,
  shouldProduce,
  SNAPSHOT_AGE_MS,
  SNAPSHOT_OP_THRESHOLD,
} from "../../../src/core/sync/snapshot-policy.ts";

const NOW = Date.UTC(2026, 5, 1);
const lastSeen = (headerCount: number, ageMs: number) => ({ headerCount, createdWallMs: NOW - ageMs });
const produce = (appliedOpCount: number, seen: ReturnType<typeof lastSeen> | null, firstOpAgeMs = 0) =>
  shouldProduce({ appliedOpCount, lastSeen: seen, firstOpWallMs: NOW - firstOpAgeMs, nowMs: NOW });

describe("shouldProduce", () => {
  it("needs more than the threshold of ops beyond the last snapshot seen", () => {
    expect(SNAPSHOT_OP_THRESHOLD).toBe(10_000);
    expect(produce(10_000, null)).toBe(false);
    expect(produce(10_001, null)).toBe(true);
    expect(produce(10_500, lastSeen(500, 0))).toBe(false);
    expect(produce(10_501, lastSeen(500, 0))).toBe(true);
  });

  it("is due when the last snapshot seen is 30 days old", () => {
    expect(produce(5, lastSeen(5, SNAPSHOT_AGE_MS - 1))).toBe(false);
    expect(produce(5, lastSeen(5, SNAPSHOT_AGE_MS))).toBe(true);
    expect(produce(5, lastSeen(5, SNAPSHOT_AGE_MS + 1))).toBe(true);
  });

  it("with no snapshot, counts the age from the group's first op", () => {
    expect(produce(5, null, SNAPSHOT_AGE_MS - 1)).toBe(false);
    expect(produce(5, null, SNAPSHOT_AGE_MS)).toBe(true);
  });

  it("never produces from no ops", () => {
    expect(produce(0, null, SNAPSHOT_AGE_MS)).toBe(false);
  });
});

describe("chooseSnapshot", () => {
  const listed = (id: string, headerCount: number) => ({ id, manifest: { headerCount } });

  it("prefers the larger header count, then the larger id, and leaves its input alone", () => {
    const input = [listed("a", 1), listed("b", 9), listed("c", 9)];
    expect(chooseSnapshot(input).map((s) => s.id)).toEqual(["c", "b", "a"]);
    expect(input.map((s) => s.id)).toEqual(["a", "b", "c"]);
  });
});

describe("shouldBootstrap", () => {
  const base = { hasForeignOps: true, lastPullAtMs: NOW, newestSnapshotWallMs: NOW, nowMs: NOW, forced: false };

  it("is true for a device with nothing from others once a snapshot exists", () => {
    expect(shouldBootstrap({ ...base, hasForeignOps: false, lastPullAtMs: null })).toBe(true);
    expect(shouldBootstrap({ ...base, hasForeignOps: false, newestSnapshotWallMs: null })).toBe(false);
  });

  it("is true after more than 90 days without a pull, when a newer snapshot exists", () => {
    const away = (gap: number, snapshotAge: number) =>
      shouldBootstrap({ ...base, lastPullAtMs: NOW - gap, newestSnapshotWallMs: NOW - snapshotAge });
    expect(away(RESYNC_GAP_MS, 0)).toBe(false);
    expect(away(RESYNC_GAP_MS + 1, 0)).toBe(true);
    expect(away(RESYNC_GAP_MS + 1, RESYNC_GAP_MS + 2)).toBe(false);
  });

  it("is not true for an ordinary device, or one that never pulled but holds others' ops", () => {
    expect(shouldBootstrap(base)).toBe(false);
    expect(shouldBootstrap({ ...base, lastPullAtMs: null })).toBe(false);
  });

  it("is true when forced", () => {
    expect(shouldBootstrap({ ...base, forced: true, newestSnapshotWallMs: null })).toBe(true);
  });
});
