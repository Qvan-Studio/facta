import * as fc from "fast-check";
import { fork, forkTrim, duplicateSupersede, mergedPins, nearDuplicates, pinRaceRevise, supersedeCycle } from "./chains.ts";
import { expireOfflineTouch, expireRule } from "./expire.ts";
import { forgetTwice, forgetVsConcurrent, forgetVsJoin, reviseAfterForget } from "./forget.ts";
import { groupSettingLww, lateDevice } from "./group.ts";
import type { Scenario, ScenarioGen } from "./types.ts";

export type { Scenario } from "./types.ts";

/** One generator per apply-rules row, then the Expire rule, group settings and the late device. */
export const SCENARIO_GENERATORS: Readonly<Record<string, ScenarioGen>> = {
  fork,
  nearDuplicates,
  supersedeCycle,
  duplicateSupersede,
  forgetVsConcurrent,
  reviseAfterForget,
  pinRaceRevise,
  forgetTwice,
  forgetVsJoin,
  mergedPins,
  expireRule,
  forkTrim,
  groupSettingLww,
  lateDevice,
  expireOfflineTouch,
};

/** The Expire rule has the most inputs (pin, manual, five kinds of later op, the cutoff), so it is drawn more often. */
const WEIGHT: Readonly<Record<string, number>> = { expireRule: 4 };
const MAX_SCENARIOS = 4;

/** One scenario of any family; `slot` keeps its ids apart from other scenarios of the same run. */
export const scenarioArbAt = (slot: number, future = true): fc.Arbitrary<Scenario> =>
  fc.oneof(...Object.entries(SCENARIO_GENERATORS).map(([name, gen]) => ({ weight: WEIGHT[name] ?? 1, arbitrary: gen(slot, future) })));

export const scenarioArb: fc.Arbitrary<Scenario> = scenarioArbAt(0);

/** 1 to 4 scenarios, one id slot each. The first is always drawn; each later one is dropped one time
 *  in three, so every count is common and shrinking removes scenarios from the end. With `future`
 *  false no op is ever clock-ahead: the property uses that when replica C's clock is skewed, because
 *  the harness's "held ops must not move the clock" check reads a pending op that turns clock-ahead
 *  after `correct-clock` rewinds C as a violation. */
export const scenariosArbFor = (future: boolean): fc.Arbitrary<readonly Scenario[]> =>
  fc
    .tuple(
      scenarioArbAt(0, future),
      ...Array.from({ length: MAX_SCENARIOS - 1 }, (_, i) =>
        fc.oneof({ weight: 1, arbitrary: fc.constant(undefined) }, { weight: 2, arbitrary: scenarioArbAt(i + 1, future) }),
      ),
    )
    .map((drawn) => drawn.filter((s): s is Scenario => s !== undefined));

export const scenariosArb: fc.Arbitrary<readonly Scenario[]> = scenariosArbFor(true);
