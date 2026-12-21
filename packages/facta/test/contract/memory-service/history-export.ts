import { describe, expect, it } from "vitest";
import { CTX, SCOPE, OTHER_SCOPE, useService, type MakeStore } from "./harness.ts";

const UNKNOWN_ID = "00000000-0000-7000-8000-000000000000";

async function collect(lines: AsyncGenerator<string>): Promise<string[]> {
  const out: string[] = [];
  for await (const line of lines) out.push(line);
  return out;
}

export function historyExportContract(makeStore: MakeStore): void {
  describe("history", () => {
    const open = useService(makeStore);

    it("lists both versions and the component's op events, including the Pin", async () => {
      const { service } = await open();
      const v1 = await service.remember(CTX, { text: "Use pnpm in this repo", scope: SCOPE, source: "agent" });
      const v2 = await service.update(CTX, { id: v1.id, text: "Use bun in this repo", source: "agent" });
      await service.pin(CTX, { id: v1.id, value: true });
      const history = await service.history(CTX, { id: v1.id });
      expect(history.versions.map((v) => v.id).sort()).toEqual([v1.id, v2.id].sort());
      const head = history.versions.find((v) => v.id === v2.id);
      expect(head).toMatchObject({ status: "live", text: "Use bun in this repo", origin: { agent: "test-agent" } });
      expect(history.versions.find((v) => v.id === v1.id)).toMatchObject({ status: "superseded" });
      expect(history.events.map((e) => e.type).sort()).toEqual(["pin/v1", "remember/v1", "revise/v1"]);
      expect(history.events.every((e) => typeof e.hlc === "string" && typeof e.deviceId === "string")).toBe(true);
    });

    it("shows text as null once the content is gone", async () => {
      const { service } = await open();
      const v1 = await service.remember(CTX, { text: "Use pnpm in this repo", scope: SCOPE, source: "agent" });
      await service.forget(CTX, { id: v1.id });
      const history = await service.history(CTX, { id: v1.id });
      expect(history.versions[0]).toMatchObject({ status: "forgotten", text: null });
      expect(history.versions[0]?.forgottenBy).not.toBeNull();
    });

    it("rejects an unknown id with NotFoundError", async () => {
      const { service } = await open();
      await expect(service.history(CTX, { id: UNKNOWN_ID })).rejects.toMatchObject({ code: "not_found" });
    });
  });

  describe("exportJsonl", () => {
    const open = useService(makeStore);

    it("yields one parseable line per live head and none for forgotten ones", async () => {
      const { service } = await open();
      const a = await service.remember(CTX, { text: "Use pnpm in this repo", scope: SCOPE, tags: ["tooling"], source: "manual" });
      const b = await service.remember(CTX, { text: "Prefer small commits", scope: OTHER_SCOPE, source: "agent" });
      const gone = await service.remember(CTX, { text: "Never commit .env files", scope: SCOPE, source: "agent" });
      await service.forget(CTX, { id: gone.id });
      await service.pin(CTX, { id: a.id, value: true });
      const lines = await collect(service.exportJsonl(CTX, {}));
      expect(lines).toHaveLength(2);
      expect(lines.every((line) => line.endsWith("\n"))).toBe(true);
      const parsed = lines.map((line) => JSON.parse(line) as Record<string, unknown>);
      expect(parsed.map((p) => p["id"]).sort()).toEqual([a.id, b.id].sort());
      const first = parsed.find((p) => p["id"] === a.id);
      expect(first).toMatchObject({
        v: 1, scope: SCOPE, kind: "fact", tags: ["tooling"], source: "manual", pinned: true,
        origin: { agent: "test-agent", sessionId: "session-1" }, text: "Use pnpm in this repo",
      });
      expect(Object.keys(first ?? {})).toEqual(["v", "id", "scope", "kind", "tags", "source", "pinned", "createdAt", "origin", "text"]);
    });

    it("filters by scope and pages past the page size", async () => {
      const { service } = await open();
      for (let i = 0; i < 205; i += 1) {
        await service.remember(CTX, { text: `unique note number${i} zq${i}`, scope: i % 5 === 0 ? OTHER_SCOPE : SCOPE, source: "agent" });
      }
      expect(await collect(service.exportJsonl(CTX, { scopes: [OTHER_SCOPE] }))).toHaveLength(41);
      expect(await collect(service.exportJsonl(CTX, {}))).toHaveLength(205);
    });
  });
}
