import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { fcParams } from "../support/fc.ts";
import { simCommandsArb } from "../support/sim/commands.ts";
import { GENESIS_RECOVERY_KEY } from "../support/sim/fixtures.ts";
import { referenceView } from "../support/sim/view.ts";
import { runWorld, type WorldConfig } from "../support/sim/world.ts";

const PROPERTY_TIMEOUT_MS = 10 * 60 * 1000;
const MIN_SKEW_MS = 6 * 60 * 1000;
const MAX_SKEW_MS = 20 * 60 * 1000;
const OP_TYPE_COUNT = 13;

/** Replica C's wall clock runs ahead in half of the runs. */
const worldConfigArb: fc.Arbitrary<WorldConfig> = fc.record({
  cSkewMs: fc.oneof(fc.constant(0), fc.integer({ min: MIN_SKEW_MS, max: MAX_SKEW_MS })),
  seed: fc.nat({ max: 2 ** 31 - 1 }),
  injected: fc.constant([]),
  reservedIds: fc.constant<ReadonlySet<string>>(new Set()),
});

describe("replica convergence", () => {
  it(
    "three replicas exchanging ops in random order reach the same state, a function of the op set",
    async () => {
      await fc.assert(
        fc.property(worldConfigArb, simCommandsArb, (config, commands) => {
          const result = runWorld(config, commands); // clock and authoring invariants run inside
          const [a, b, c] = result.views;
          expect(b).toStrictEqual(a);
          expect(c).toStrictEqual(a);
          expect(a).toStrictEqual(referenceView(result.appliedUnion, a.pending, GENESIS_RECOVERY_KEY));
          expect(a.pending.every((p) => p.reason === "unknown-signer" && result.intruderOps.has(p.opId))).toBe(true);
          expect(a.pending).toHaveLength(result.intruderOps.size);
          expect(new Set(result.appliedUnion.map((op) => op.structure.type)).size).toBe(OP_TYPE_COUNT);
        }),
        fcParams(),
      );
    },
    PROPERTY_TIMEOUT_MS,
  );
});
