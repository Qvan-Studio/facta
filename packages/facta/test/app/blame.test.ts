import { describe, expect, it } from "vitest";
import { createFakeEmbedder } from "../../src/adapters/embedder-fake/fake-embedder.ts";
import { createMemoryStore } from "../../src/adapters/memory/index.ts";
import { blame } from "../../src/app/blame.ts";
import { createMemoryService } from "../../src/app/index.ts";
import { FakeClock } from "../support/fake-clock.ts";

const DEVICE = "d".repeat(43);
const START = Date.UTC(2026, 0, 1);

async function scenario() {
  const store = createMemoryStore();
  const clock = new FakeClock(START);
  const services = createMemoryService({
    store,
    embedder: createFakeEmbedder(),
    clock,
    device: { deviceId: DEVICE, syncGroupId: "g".repeat(22) },
  });
  const ctx = { agent: "claude-code", sessionId: "s-1" };
  const { id } = await services.remember(ctx, { text: "Deploy on Tuesdays", scope: "global", source: "agent" });
  clock.advance(1000);
  const { id: second } = await services.update({ agent: "codex" }, { id, text: "Deploy on Thursdays", source: "agent" });
  clock.advance(1000);
  await services.pin({ agent: "viewer" }, { id: second, value: true });
  return { store, clock, services, first: id, second };
}

describe("blame", () => {
  it("lists every op of the memory in order, with who learned it", async () => {
    const { store, first, second } = await scenario();
    const ops = await blame({ store, deviceId: DEVICE }, second);
    expect(ops?.map((op) => op.opType)).toEqual(["remember/v1", "revise/v1", "pin/v1"]);
    expect(ops?.map((op) => [op.agent, op.sessionId, op.contentRemoved])).toEqual([
      ["claude-code", "s-1", false],
      ["codex", null, false],
      [null, null, false],
    ]);
    expect(ops?.map((op) => op.targetVersionId)).toEqual([null, first, second]);
    expect(ops?.[0]).toMatchObject({ opId: first, deviceId: DEVICE, isThisDevice: true, at: new Date(START).toISOString() });
    expect(ops?.[0]?.hlc).toMatch(/^[0-9a-z]{9}-[0-9a-z]{4}$/);
  });

  it("marks content as removed after a forget", async () => {
    const { store, clock, services, second } = await scenario();
    clock.advance(1000);
    await services.forget({ agent: "viewer" }, { id: second });
    const ops = await blame({ store, deviceId: DEVICE }, second);
    expect(ops?.map((op) => [op.opType, op.contentRemoved, op.agent])).toEqual([
      ["remember/v1", true, null],
      ["revise/v1", true, null],
      ["pin/v1", false, null],
      ["forget/v1", false, null],
    ]);
    expect(ops?.at(-1)?.targetVersionId).toBe(second);
  });

  it("says when an op came from another device", async () => {
    const { store, second } = await scenario();
    const ops = await blame({ store, deviceId: "e".repeat(43) }, second);
    expect(ops?.every((op) => op.isThisDevice === false)).toBe(true);
  });

  it("answers null for an unknown id", async () => {
    const { store } = await scenario();
    expect(await blame({ store, deviceId: DEVICE }, "0190a000-0000-7000-8000-000000000009")).toBeNull();
  });
});

describe("recall with recordUse: false", () => {
  it("returns the memory and writes neither a Touch nor usage", async () => {
    const { store, services, second } = await scenario();
    const before = (await store.ops.since({}, 100)).ops.length;
    const found = await services.recall({ agent: "viewer" }, { query: "deploy", currentScope: null, recordUse: false });
    expect(found.memories.map((memory) => memory.id)).toEqual([second]);
    expect((await store.ops.since({}, 100)).ops.length).toBe(before);
    expect((await store.usage.usage([second])).get(second)).toMatchObject({ useCount: 0 });
  });
});
