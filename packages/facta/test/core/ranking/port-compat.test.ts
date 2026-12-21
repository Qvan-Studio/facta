import { describe, expectTypeOf, it } from "vitest";
import type { ChainKeeperFacts, StoreCandidate, TrimFacts, UsageStats as PortUsageStats, VectorHit } from "../../../src/core/ports/store.ts";
import type { KeeperInput, TrimCandidate } from "../../../src/core/keeper.ts";
import type { CandidateBase, UsageStats } from "../../../src/core/ranking/candidate.ts";
import type { SimilarityMatch } from "../../../src/core/ranking/thresholds.ts";

// The ranking and keeper sources must not import core/ports, so these structural types are
// declared separately. This test (checked by `bun run typecheck`) fails to compile when the
// port's types stop being assignable to them.
describe("Store port types stay assignable to the domain's structural inputs", () => {
  it("is checked at type level", () => {
    expectTypeOf<StoreCandidate>().toExtend<CandidateBase>();
    expectTypeOf<PortUsageStats>().toExtend<UsageStats>();
    expectTypeOf<VectorHit>().toExtend<SimilarityMatch>();
    expectTypeOf<ChainKeeperFacts>().toExtend<KeeperInput>();
    expectTypeOf<TrimFacts>().toExtend<TrimCandidate>();
  });
});
