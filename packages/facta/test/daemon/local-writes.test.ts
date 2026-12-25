import { describe, expect, it } from "vitest";
import { createMemoryStore } from "../../src/adapters/memory/index.ts";
import { commitOps } from "../../src/app/commit.ts";
import { watchLocalWrites } from "../../src/daemon/local-writes.ts";
import { remember, testDeviceId } from "../support/ops.ts";

describe("watchLocalWrites", () => {
  function watched() {
    const seen = { writes: 0 };
    const store = watchLocalWrites(createMemoryStore(), testDeviceId("here"), () => void (seen.writes += 1));
    return { store, seen };
  }

  it("tells of a committed op of this device, once, and not of a duplicate", async () => {
    const { store, seen } = watched();
    const op = remember({}, { device: testDeviceId("here") });
    await commitOps(store, [op]);
    expect(seen.writes).toBe(1);
    await commitOps(store, [op]);
    expect(seen.writes).toBe(1);
  });

  it("says nothing about another device's op, as a pull applies", async () => {
    const { store, seen } = watched();
    await commitOps(store, [remember({}, { device: testDeviceId("there") })]);
    expect(seen.writes).toBe(0);
  });

  it("says nothing when the transaction fails", async () => {
    const { store, seen } = watched();
    const failing = store.transact((tx) => {
      tx.ops.append(remember({}, { device: testDeviceId("here") }));
      throw new Error("made up");
    });
    await expect(failing).rejects.toThrow("made up");
    expect(seen.writes).toBe(0);
  });
});
