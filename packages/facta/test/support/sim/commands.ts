import * as fc from "fast-check";
import type { HistoryRetention, MemorySource, TouchKind } from "../../../src/core/op/types.ts";

export type NoiseAction =
  | { readonly op: "remember"; readonly source: MemorySource }
  | { readonly op: "revise"; readonly pick: number }
  | { readonly op: "supersede"; readonly pickA: number; readonly pickB: number }
  | { readonly op: "forget"; readonly pick: number }
  | { readonly op: "pin"; readonly pick: number; readonly value: boolean }
  | { readonly op: "touch"; readonly pick: number; readonly kind: TouchKind }
  | { readonly op: "expire"; readonly pick: number; readonly cutoffBackMs: number }
  | { readonly op: "trim"; readonly pick: number }
  | { readonly op: "group-setting"; readonly value: HistoryRetention }
  | { readonly op: "device-add-l" }
  | { readonly op: "device-remove-l" }
  | { readonly op: "key-epoch" };

export type ReplicaIndex = 0 | 1 | 2;

/** Plain data: all randomness comes from seeds stored in the commands, so fast-check can shrink
 *  and replay them. */
export type SimCommand =
  | { readonly kind: "author"; readonly replica: ReplicaIndex; readonly action: NoiseAction }
  | { readonly kind: "push"; readonly replica: ReplicaIndex }
  | {
      readonly kind: "pull";
      readonly replica: ReplicaIndex;
      readonly fraction: number;
      readonly dupRate: number;
      readonly seed: number;
    }
  | { readonly kind: "tick"; readonly ms: number } // 0 .. 120_000, advances every wall clock
  | { readonly kind: "inject"; readonly count: number } // releases the next injected ops into the relay
  | { readonly kind: "correct-clock" }; // C's offset := 0

const MAX_TICK_MS = 120_000;
const MAX_COMMANDS = 80;
const MAX_EXPIRE_BACK_MS = 180 * 24 * 60 * 60 * 1000;
const MAX_INJECT = 6;
const MAX_SEED = 2 ** 31 - 1;

const replicaArb: fc.Arbitrary<ReplicaIndex> = fc.constantFrom<ReplicaIndex>(0, 1, 2);
const pickArb = fc.nat({ max: 1000 });

const sourceArb = fc.constantFrom<MemorySource>("manual", "agent", "extracted");
const touchKindArb = fc.constantFrom<TouchKind>("used", "surfaced");
const retentionArb = fc.constantFrom<HistoryRetention>("trim", "keep");
const cutoffBackArb = fc.integer({ min: 0, max: MAX_EXPIRE_BACK_MS });

const noiseActionArb: fc.Arbitrary<NoiseAction> = fc.oneof(
  { weight: 4, arbitrary: sourceArb.map((source) => ({ op: "remember" as const, source })) },
  { weight: 3, arbitrary: pickArb.map((pick) => ({ op: "revise" as const, pick })) },
  { weight: 2, arbitrary: fc.record({ op: fc.constant("supersede" as const), pickA: pickArb, pickB: pickArb }) },
  { weight: 1, arbitrary: pickArb.map((pick) => ({ op: "forget" as const, pick })) },
  { weight: 2, arbitrary: fc.record({ op: fc.constant("pin" as const), pick: pickArb, value: fc.boolean() }) },
  { weight: 2, arbitrary: fc.record({ op: fc.constant("touch" as const), pick: pickArb, kind: touchKindArb }) },
  {
    weight: 1,
    arbitrary: fc.record({ op: fc.constant("expire" as const), pick: pickArb, cutoffBackMs: cutoffBackArb }),
  },
  { weight: 1, arbitrary: pickArb.map((pick) => ({ op: "trim" as const, pick })) },
  { weight: 1, arbitrary: retentionArb.map((value) => ({ op: "group-setting" as const, value })) },
  { weight: 1, arbitrary: fc.constant({ op: "device-add-l" as const }) },
  { weight: 1, arbitrary: fc.constant({ op: "device-remove-l" as const }) },
  { weight: 1, arbitrary: fc.constant({ op: "key-epoch" as const }) },
);

const pullArb = fc.record({
  kind: fc.constant("pull" as const),
  replica: replicaArb,
  fraction: fc.integer({ min: 1, max: 10 }).map((n) => n / 10),
  dupRate: fc.constantFrom(0, 0.1, 0.3, 0.6),
  seed: fc.nat({ max: MAX_SEED }),
});

const simCommandArb: fc.Arbitrary<SimCommand> = fc.oneof(
  {
    weight: 8,
    arbitrary: fc.record({ kind: fc.constant("author" as const), replica: replicaArb, action: noiseActionArb }),
  },
  { weight: 4, arbitrary: fc.record({ kind: fc.constant("push" as const), replica: replicaArb }) },
  { weight: 5, arbitrary: pullArb },
  {
    weight: 3,
    arbitrary: fc.record({ kind: fc.constant("tick" as const), ms: fc.integer({ min: 0, max: MAX_TICK_MS }) }),
  },
  {
    weight: 2,
    arbitrary: fc.record({ kind: fc.constant("inject" as const), count: fc.integer({ min: 1, max: MAX_INJECT }) }),
  },
  { weight: 1, arbitrary: fc.constant({ kind: "correct-clock" as const }) },
);

export const simCommandsArb: fc.Arbitrary<SimCommand[]> = fc.array(simCommandArb, {
  maxLength: MAX_COMMANDS,
  size: "medium", // the default size would keep almost every run under ten commands
});
