import { describe, expect, it } from "vitest";
import {
  DAY_MS,
  KEEPER_WINDOW_DAYS,
  SURFACED_TOUCH_INTERVAL_DAYS,
  TRIM_AFTER_DAYS,
  expireCutoffMs,
  isKeeper,
  isTrimEligible,
  needsSurfacedTouch,
  type KeeperInput,
  type TrimCandidate,
} from "../../src/core/keeper.ts";

const NOW = 1_800_000_000_000;
const stale: KeeperInput = Object.freeze({
  pinned: false,
  manual: false,
  hasUsedTouch: false,
  createdAt: NOW - KEEPER_WINDOW_DAYS * DAY_MS - 1,
  lastSurfacedTouchAt: null,
});

describe("isKeeper", () => {
  it("is false for a stale chain with no reason", () => {
    expect(isKeeper(stale, NOW)).toBe(false);
  });

  it.each([
    ["pinned", { pinned: true }],
    ["manual", { manual: true }],
    ["used touch", { hasUsedTouch: true }],
    ["created exactly at the window edge", { createdAt: NOW - KEEPER_WINDOW_DAYS * DAY_MS }],
    ["surfaced exactly at the window edge", { lastSurfacedTouchAt: NOW - KEEPER_WINDOW_DAYS * DAY_MS }],
    ["surfaced recently", { lastSurfacedTouchAt: NOW - DAY_MS }],
    ["created in the future (clock skew)", { createdAt: NOW + DAY_MS }],
  ] as const)("keeps on its own: %s", (_name, over) => {
    expect(isKeeper({ ...stale, ...over }, NOW)).toBe(true);
  });

  it("is stale 1 ms past the window", () => {
    expect(isKeeper({ ...stale, createdAt: NOW - KEEPER_WINDOW_DAYS * DAY_MS - 1 }, NOW)).toBe(false);
  });

  it("a surfaced touch rescues an old creation, but an old surfaced touch does not", () => {
    expect(isKeeper({ ...stale, createdAt: 0, lastSurfacedTouchAt: NOW - DAY_MS }, NOW)).toBe(true);
    expect(isKeeper({ ...stale, createdAt: 0, lastSurfacedTouchAt: NOW - KEEPER_WINDOW_DAYS * DAY_MS - 1 }, NOW)).toBe(false);
  });
});

describe("expireCutoffMs", () => {
  it("is the start of the keeper window", () => {
    expect(expireCutoffMs(NOW)).toBe(NOW - KEEPER_WINDOW_DAYS * DAY_MS);
  });
});

describe("needsSurfacedTouch", () => {
  it.each([
    ["never emitted", null, true],
    ["one day before the interval", NOW - (SURFACED_TOUCH_INTERVAL_DAYS - 1) * DAY_MS, false],
    ["exactly the interval", NOW - SURFACED_TOUCH_INTERVAL_DAYS * DAY_MS, true],
    ["past the interval", NOW - (SURFACED_TOUCH_INTERVAL_DAYS + 1) * DAY_MS, true],
    ["in the future", NOW + DAY_MS, false],
  ] as const)("%s", (_name, last, expected) => {
    expect(needsSurfacedTouch(last, NOW)).toBe(expected);
  });
});

describe("isTrimEligible", () => {
  const eligible: TrimCandidate = Object.freeze({
    isHead: false,
    createdAt: NOW - TRIM_AFTER_DAYS * DAY_MS - 1,
    trimmed: false,
    forgotten: false,
    forkDemoted: false,
  });

  it("is true when every condition holds and history is trim", () => {
    expect(isTrimEligible(eligible, NOW, "trim")).toBe(true);
  });

  it.each([
    ["history is keep", {}, "keep"],
    ["it is the head", { isHead: true }, "trim"],
    ["already trimmed", { trimmed: true }, "trim"],
    ["forgotten", { forgotten: true }, "trim"],
    ["fork demoted", { forkDemoted: true }, "trim"],
    ["exactly 90 days old", { createdAt: NOW - TRIM_AFTER_DAYS * DAY_MS }, "trim"],
    ["younger than 90 days", { createdAt: NOW - DAY_MS }, "trim"],
  ] as const)("is false when %s", (_name, over, history) => {
    expect(isTrimEligible({ ...eligible, ...over }, NOW, history)).toBe(false);
  });
});
