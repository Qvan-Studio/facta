import { describe, expect, it } from "vitest";
import { nextUnit } from "../../../src/app/sync/push-cut.ts";
import type { OutboxEntry } from "../../../src/core/ports/index.ts";

type Kind = "memory" | "remove" | "epoch";

const STRUCTURE = {
  memory: { type: "pin/v1", chain: "c", value: true },
  remove: { type: "device-remove/v1", key: "k" },
  epoch: { type: "key-epoch/v1", epochId: "e", wrappedKeys: [] },
} as const;

const outbox = (...kinds: Kind[]): OutboxEntry[] =>
  kinds.map((kind, index) => ({ opId: `${kind}-${index}`, op: { structure: STRUCTURE[kind] } }) as unknown as OutboxEntry);

const many = (kind: Kind, count: number): Kind[] => Array.from({ length: count }, () => kind);
const ids = (entries: readonly OutboxEntry[]): string[] => entries.map((entry) => entry.opId);

describe("nextUnit", () => {
  it("is empty for an empty outbox", () => {
    expect(nextUnit([], 100)).toEqual([]);
  });

  it("takes ordinary ops up to the limit, and stops before a trust op", () => {
    expect(nextUnit(outbox(...many("memory", 5)), 3)).toHaveLength(3);
    expect(ids(nextUnit(outbox("memory", "memory", "remove", "epoch"), 100))).toEqual(["memory-0", "memory-1"]);
  });

  it("takes a run of trust ops alone", () => {
    expect(ids(nextUnit(outbox("remove", "epoch", "memory"), 100))).toEqual(["remove-0", "epoch-1"]);
  });

  it("never cuts a long run of trust ops between a removal and its epoch", () => {
    const pairs: Kind[] = Array.from({ length: 51 }, (): Kind[] => ["remove", "epoch"]).flat();
    expect(nextUnit(outbox(...pairs), 100)).toHaveLength(100);
    // The removal at index 99 has its epoch at 100: both wait for the next request.
    expect(nextUnit(outbox("epoch", ...pairs), 100)).toHaveLength(99);
    expect(nextUnit(outbox(...many("remove", 3), "epoch", "remove", "epoch"), 5)).toHaveLength(4);
  });

  it("cuts a run with no epoch inside the limit at the limit", () => {
    expect(nextUnit(outbox(...many("remove", 7)), 5)).toHaveLength(5);
  });
});
