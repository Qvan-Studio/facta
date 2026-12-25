import { describe, expect, it } from "vitest";
import { DAY_MS, expireCutoffMs } from "../../../src/core/keeper.ts";
import { touch, testDeviceId } from "../../support/ops.ts";
import { CTX, OTHER_SCOPE, SCOPE, START_MS, opsOfType, useService, type MakeStore } from "./harness.ts";
import { apply } from "../harness.ts";

const DEV_B = testDeviceId("dev-b");

async function expiredIds(store: Parameters<typeof apply>[0]): Promise<string[]> {
  const page = await store.memories.heads({ statuses: ["expired"] }, { limit: 200 });
  return page.items.map((record) => record.id);
}

export function pruneContract(makeStore: MakeStore): void {
  describe("prune", () => {
    const open = useService(makeStore);

    it("expires an unused agent memory past the keeper window, with the cutoff at the window start", async () => {
      const { service, store, clock } = await open();
      const stored = await service.remember(CTX, { text: "Temporary note", scope: SCOPE, source: "agent" });
      clock.advance(181 * DAY_MS);
      const result = await service.prune(CTX);
      expect(result).toEqual({ expired: [stored.id], trimmed: [], more: false });
      expect(await expiredIds(store)).toEqual([stored.id]);
      const [op] = await opsOfType(store, "expire/v1");
      expect(op?.structure).toEqual({ type: "expire/v1", chain: stored.id, cutoff: expireCutoffMs(START_MS + 181 * DAY_MS) });
      expect(op?.content).toBeNull();
    });

    it("expires extracted memories too, and names the head of a multi-version chain", async () => {
      const { service, store, clock } = await open();
      const v1 = await service.rememberExtracted(CTX, { text: "Extracted note", scope: SCOPE });
      if (v1 === null) throw new Error("nothing was saved");
      const v2 = await service.update(CTX, { id: v1.id, text: "Extracted note v2", source: "extracted" });
      clock.advance(181 * DAY_MS);
      const result = await service.prune(CTX);
      expect(result.expired).toEqual([v2.id]);
      expect(await expiredIds(store)).toEqual([v2.id]);
    });

    it("keeps manual, pinned, recalled and recently surfaced chains", async () => {
      const { service, store, clock } = await open();
      const manual = await service.remember(CTX, { text: "Manual note", scope: SCOPE, source: "manual" });
      const pinned = await service.remember(CTX, { text: "Pinned note", scope: SCOPE, source: "agent" });
      await service.pin(CTX, { id: pinned.id, value: true });
      const recalled = await service.remember(CTX, { text: "Recalled note about zebras", scope: SCOPE, source: "agent" });
      await service.recall(CTX, { query: "zebras", currentScope: SCOPE });
      const surfaced = await service.remember(CTX, { text: "Surfaced note", scope: SCOPE, source: "agent" });
      const doomed = await service.remember(CTX, { text: "Doomed note", scope: OTHER_SCOPE, source: "agent" });
      clock.advance(171 * DAY_MS);
      await service.context(CTX, { currentScope: SCOPE }); // surfaces every SCOPE memory, not the other repo's
      clock.advance(10 * DAY_MS);
      const result = await service.prune(CTX);
      expect(result.expired).toEqual([doomed.id]);
      expect(await expiredIds(store)).toEqual([doomed.id]);
      for (const kept of [manual, pinned, recalled, surfaced]) {
        expect((await store.memories.get(kept.id))?.status).toBe("live");
      }
    });

    it("expires nothing inside the keeper window", async () => {
      const { service, clock } = await open();
      await service.remember(CTX, { text: "Fresh note", scope: SCOPE, source: "agent" });
      clock.advance(180 * DAY_MS);
      expect(await service.prune(CTX)).toEqual({ expired: [], trimmed: [], more: false });
    });

    it("appends no second Expire when run twice", async () => {
      const { service, store, clock } = await open();
      await service.remember(CTX, { text: "Temporary note", scope: SCOPE, source: "agent" });
      clock.advance(181 * DAY_MS);
      await service.prune(CTX);
      expect(await service.prune(CTX)).toEqual({ expired: [], trimmed: [], more: false });
      expect(await opsOfType(store, "expire/v1")).toHaveLength(1);
    });

    it("revives a chain when another device's offline Touch falls inside the window", async () => {
      const { service, store, clock } = await open();
      const stored = await service.remember(CTX, { text: "Temporary note", scope: SCOPE, source: "agent" });
      clock.advance(181 * DAY_MS);
      const now = clock.wallMs();
      await service.prune(CTX);
      expect(await expiredIds(store)).toEqual([stored.id]);
      // dev-b used the memory 10 days ago while offline: before our Expire, after its cutoff.
      await apply(store, touch(stored.id, "used", { at: now - 10 * DAY_MS, device: DEV_B }));
      expect(await expiredIds(store)).toEqual([]);
      expect((await store.memories.get(stored.id))?.status).toBe("live");
    });

    it("does not revive a chain for a Touch older than the window", async () => {
      const { service, store, clock } = await open();
      const stored = await service.remember(CTX, { text: "Temporary note", scope: SCOPE, source: "agent" });
      clock.advance(181 * DAY_MS);
      const now = clock.wallMs();
      await service.prune(CTX);
      await apply(store, touch(stored.id, "used", { at: now - 181 * DAY_MS + 1, device: DEV_B }));
      expect(await expiredIds(store)).toEqual([stored.id]);
    });

    it("keeps a chain that another device recalled", async () => {
      const { service, store, clock } = await open();
      const stored = await service.remember(CTX, { text: "Temporary note", scope: SCOPE, source: "agent" });
      await apply(store, touch(stored.id, "used", { at: START_MS + DAY_MS, device: DEV_B }));
      clock.advance(181 * DAY_MS);
      expect(await service.prune(CTX)).toEqual({ expired: [], trimmed: [], more: false });
    });
  });
}
