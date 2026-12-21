import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { fcParams } from "../support/fc.ts";
import { simCommandsArb } from "../support/sim/commands.ts";
import { FIXED_INJECTED, GENESIS_RECOVERY_KEY } from "../support/sim/fixtures.ts";
import { scenariosArbFor } from "../support/sim/scenarios/index.ts";
import { referenceView } from "../support/sim/view.ts";
import { runWorld, type WorldConfig } from "../support/sim/world.ts";

const PROPERTY_TIMEOUT_MS = 10 * 60 * 1000;
const MIN_SKEW_MS = 6 * 60 * 1000;
const MAX_SKEW_MS = 20 * 60 * 1000;
const OP_TYPE_COUNT = 13;

/** Replica C's wall clock runs ahead in half of the runs. */
const worldConfigArb: fc.Arbitrary<Pick<WorldConfig, "cSkewMs" | "seed">> = fc.record({
  cSkewMs: fc.oneof(fc.constant(0), fc.integer({ min: MIN_SKEW_MS, max: MAX_SKEW_MS })),
  seed: fc.nat({ max: 2 ** 31 - 1 }),
});

describe("replica convergence", () => {
  it(
    "three replicas exchanging ops in random order reach the same state, a function of the op set",
    async () => {
      await fc.assert(
        fc.property(worldConfigArb, scenariosArbFor(true), scenariosArbFor(false), simCommandsArb, (base, future, near, commands) => {
          const scenarios = base.cSkewMs === 0 ? future : near; // see scenariosArbFor
          const injected = scenarios.flatMap((s) => s.ops);
          const injectedIds = [...FIXED_INJECTED, ...injected].map((op) => op.opId);
          expect(new Set(injectedIds).size).toBe(injectedIds.length); // scenario ids never collide
          const config: WorldConfig = { ...base, injected, reservedIds: new Set(scenarios.flatMap((s) => s.reservedIds)) };
          const result = runWorld(config, commands); // clock and authoring invariants run inside
          const [a, b, c] = result.views;
          expect(b).toStrictEqual(a);
          expect(c).toStrictEqual(a);
          expect(a).toStrictEqual(referenceView(result.appliedUnion, a.pending, GENESIS_RECOVERY_KEY));
          expect(a.pending.every((p) => p.reason === "unknown-signer" && result.intruderOps.has(p.opId))).toBe(true);
          expect(a.pending).toHaveLength(result.intruderOps.size);
          expect(new Set(result.appliedUnion.map((op) => op.structure.type)).size).toBe(OP_TYPE_COUNT);
          for (const scenario of scenarios) scenario.expect(a, result.appliedUnion); // the exact apply-rules outcomes
        }),
        fcParams(),
      );
    },
    PROPERTY_TIMEOUT_MS,
  );
});
