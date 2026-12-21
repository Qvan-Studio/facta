import { readFileSync, readdirSync } from "node:fs";
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { MAX_DRIFT_MS, decodeHlc } from "../../src/core/hlc.ts";
import { FIXED_INJECTED, GENESIS_OPS, START_WALL_MS } from "../support/sim/fixtures.ts";
import { SCENARIO_GENERATORS, scenarioArb, scenariosArb, scenariosArbFor, type Scenario } from "../support/sim/scenarios/index.ts";
import { runWorld } from "../support/sim/world.ts";

const SAMPLE = { seed: 1, numRuns: 20 } as const;
const SCENARIO_DIR = new URL("../support/sim/scenarios/", import.meta.url);

/** The apply-rules situations, verbatim from docs/design.md, then the rules the table does not list. */
const EXPECTED_ROWS: Readonly<Record<string, string>> = {
  fork: "Two successors of one head (`Revise` on two offline devices)",
  nearDuplicates: "Near-duplicates created on two offline devices",
  supersedeCycle: "`Supersede` that would create a cycle (`new` already precedes `old`)",
  duplicateSupersede: "The same `Supersede` pair emitted twice",
  forgetVsConcurrent: "`Forget` concurrent with `Revise`, `Supersede` or `Pin` on the same chain",
  reviseAfterForget: "`Revise` or `Supersede` targeting an already-forgotten chain",
  pinRaceRevise: "`Pin` racing `Revise`",
  forgetTwice: "`Forget` of an already-forgotten chain",
  forgetVsJoin: "`Forget` concurrent with a `Supersede` that joins another memory to the chain",
  mergedPins: "Two components merged by `Supersede` with different pins",
  expireRule: "`Expire` (prune) and any later op on the same chain",
  forkTrim: "Fork: two successors of one head",
  groupSettingLww: "groupSettingLww",
  lateDevice: "lateDevice",
  expireOfflineTouch: "expireOfflineTouch",
};

function runAlone(scenario: Scenario, cSkewMs: number): void {
  const result = runWorld(
    { cSkewMs, seed: 1, injected: scenario.ops, reservedIds: new Set(scenario.reservedIds) },
    [],
  );
  const [a, b, c] = result.views;
  expect(b).toStrictEqual(a);
  expect(c).toStrictEqual(a);
  scenario.expect(a, result.appliedUnion);
}

describe("scenario generators, each run alone through runWorld with no commands", () => {
  it("has one generator per row, titled with the row's situation", () => {
    expect(Object.keys(SCENARIO_GENERATORS).sort()).toStrictEqual(Object.keys(EXPECTED_ROWS).sort());
  });

  for (const [name, gen] of Object.entries(SCENARIO_GENERATORS)) {
    it(`${name}: ${EXPECTED_ROWS[name]}`, async () => {
      const samples = await fc.sample(gen(0), SAMPLE);
      expect(samples).toHaveLength(SAMPLE.numRuns);
      for (const scenario of samples) {
        expect(scenario.row).toBe(EXPECTED_ROWS[name]);
        runAlone(scenario, 0);
      }
    });
  }

  it("also hold when replica C's clock runs ahead", async () => {
    for (const scenario of await fc.sample(scenarioArb, { seed: 3, numRuns: 30 })) runAlone(scenario, 600_000);
  });
});

describe("scenario arbitraries", () => {
  it("draw byte-identical ops for the same seed", async () => {
    const first = await fc.sample(scenarioArb, { seed: 7, numRuns: 5 });
    const second = await fc.sample(scenarioArb, { seed: 7, numRuns: 5 });
    expect(first.map((s) => s.ops)).toStrictEqual(second.map((s) => s.ops));
    expect(first.map((s) => s.reservedIds)).toStrictEqual(second.map((s) => s.reservedIds));
  });

  it("give the same drawn parameters different ids in different slots (a shrunk run draws equal seeds)", async () => {
    for (const [name, gen] of Object.entries(SCENARIO_GENERATORS)) {
      const slot0 = await fc.sample(gen(0), { seed: 9, numRuns: 10 });
      const slot1 = await fc.sample(gen(1), { seed: 9, numRuns: 10 });
      const ids0 = new Set(slot0.flatMap((s) => s.ops.map((op) => op.opId)));
      expect({ name, shared: slot1.flatMap((s) => s.ops.map((op) => op.opId)).filter((id) => ids0.has(id)) }).toStrictEqual({ name, shared: [] });
    }
  });

  it("draw 1 to 4 scenarios whose op ids never collide with each other or with the fixtures", async () => {
    const fixtureIds = new Set([...FIXED_INJECTED, ...GENESIS_OPS].map((op) => op.opId));
    const counts = new Set<number>();
    for (const scenarios of await fc.sample(scenariosArb, { seed: 11, numRuns: 200 })) {
      counts.add(scenarios.length);
      const opIds = scenarios.flatMap((s) => s.ops.map((op) => op.opId));
      expect(new Set(opIds).size).toBe(opIds.length);
      expect(opIds.some((id) => fixtureIds.has(id))).toBe(false);
    }
    expect([...counts].sort()).toStrictEqual([1, 2, 3, 4]);
  });
});

describe("scenario times", () => {
  const MAX_AHEAD_MS = 20 * 60 * 1000; // what the final 30 minute tick releases
  const wallsAhead = (scenarios: readonly Scenario[]): number[] =>
    scenarios.flatMap((s) => s.ops.map((op) => decodeHlc(op.hlc).wallMs - START_WALL_MS));

  it("keep every op within 20 minutes of the start, and some beyond the drift cap", async () => {
    const drawn = await fc.sample(scenariosArb, { seed: 5, numRuns: 100 });
    const ahead = drawn.flatMap(wallsAhead);
    expect(Math.max(...ahead)).toBeLessThanOrEqual(MAX_AHEAD_MS);
    expect(ahead.some((ms) => ms > MAX_DRIFT_MS)).toBe(true);
  });

  it("keep every op inside the drift cap when no future ops are allowed", async () => {
    const drawn = await fc.sample(scenariosArbFor(false), { seed: 5, numRuns: 100 });
    expect(Math.max(...drawn.flatMap(wallsAhead))).toBeLessThanOrEqual(MAX_DRIFT_MS);
  });
});

describe("scenario expectations", () => {
  it("do not use the reducer: no scenario file imports component or group reduction", () => {
    const files = readdirSync(SCENARIO_DIR).filter((name) => name.endsWith(".ts"));
    expect(files.length).toBeGreaterThanOrEqual(6);
    const forbidden = ["core/reduce/reduce-component", "core/reduce/component", "reduceComponent", "reduceGroup", "componentOf"];
    for (const file of files) {
      const source = readFileSync(new URL(file, SCENARIO_DIR), "utf8");
      for (const word of forbidden) expect({ file, found: source.includes(word) ? word : null }).toStrictEqual({ file, found: null });
      const reduceImports = [...source.matchAll(/from "([^"]*core\/reduce\/[^"]*)"/g)].map((m) => m[1]);
      for (const path of reduceImports) expect(path).toMatch(/core\/reduce\/reduce-group\.ts$/); // historyRetention only
    }
  });
});
