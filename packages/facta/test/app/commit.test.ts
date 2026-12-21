import { describe, expect, it } from "vitest";
import { commitOps } from "../../src/app/commit.ts";
import { remember } from "../support/ops.ts";
import { makeDeps } from "./support.ts";

describe("commitOps", () => {
  it("applies the ops in one transaction and returns the result", async () => {
    const { store } = makeDeps();
    const op = remember();
    const result = await commitOps(store, [op]);
    expect(result.inserted).toEqual([op.opId]);
    expect((await store.memories.get(op.opId))?.status).toBe("live");
  });

  it("rolls everything back when check throws", async () => {
    const { store } = makeDeps();
    const op = remember();
    await expect(
      commitOps(store, [op], () => {
        throw new Error("nope");
      }),
    ).rejects.toThrow("nope");
    expect(await store.ops.frontier()).toEqual({});
    expect(await store.memories.get(op.opId)).toBeNull();
  });

  it("hands check the apply result", async () => {
    const { store } = makeDeps();
    const op = remember();
    let seen: readonly string[] = [];
    await commitOps(store, [op], (result) => {
      seen = result.states.flatMap((s) => s.versions.map((v) => v.id));
    });
    expect(seen).toEqual([op.opId]);
  });
});
