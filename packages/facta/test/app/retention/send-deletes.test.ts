import { beforeEach, describe, expect, it } from "vitest";
import { createMemoryStore } from "../../../src/adapters/memory/index.ts";
import { sendRelayDeletes } from "../../../src/app/retention.ts";
import type { Transport } from "../../../src/core/ports/index.ts";
import { apply } from "../../contract/harness.ts";
import { forget, remember, resetOpBuilders } from "../../support/ops.ts";

describe("sending queued relay deletes", () => {
  beforeEach(resetOpBuilders);

  it("reaches the deletes behind a full batch that no longer holds", async () => {
    const store = createMemoryStore();
    const held = Array.from({ length: 1000 }, () => remember().opId); // never applied: nothing justifies them
    const last = remember();
    const forgotten = forget(last.opId, [last.opId]);
    await store.transact((tx) => {
      tx.sync.setPushState([...held, forgotten.opId], "complete");
      for (const opId of held) tx.sync.queueRelayDelete(opId, forgotten.opId);
    });
    await apply(store, last, forgotten);
    await store.transact((tx) => {
      tx.sync.setPushState([last.opId], "complete");
      tx.sync.queueRelayDelete(last.opId, forgotten.opId);
    });
    const sent: string[] = [];
    const transport = { deleteBodies: async (ids: readonly string[]) => void sent.push(...ids) } as unknown as Transport;

    expect(await sendRelayDeletes(store, transport, 0)).toBe(1);
    expect(sent).toEqual([last.opId]);
    expect(await store.sync.relayDeletesQueued()).toBe(1000);
  });
});
