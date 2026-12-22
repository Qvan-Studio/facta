import { describe, expect, it } from "vitest";
import { touchKinds } from "../../../contract/memory-service/harness.ts";
import { CTX, SCOPE, useHookDaemons, type HookDaemon } from "./support.ts";

const START = "/hooks/session-start";

const startBody = (cwd: string, sessionId = "s-1") => ({ sessionId, cwd, source: "startup" });
const contextOf = (json: unknown): string | null => (json as { additionalContext: string | null }).additionalContext;

describe("POST /hooks/session-start", () => {
  const { start, repo, dir } = useHookDaemons();

  async function seeded(): Promise<HookDaemon> {
    const daemon = await start();
    await daemon.remember("Use pnpm in this repo");
    const pinned = await daemon.remember("Never force push the release branch");
    await daemon.services.pin(CTX, { id: pinned, value: true });
    await daemon.remember("Write short commit subjects", "global");
    return daemon;
  }

  it("lists the repository's memories, pinned first, and the global ones", async () => {
    const daemon = await seeded();
    const res = await daemon.post(START, startBody(await repo()));
    expect(res.status).toBe(200);
    const text = contextOf(res.json) ?? "";
    expect(text.indexOf("Never force push")).toBeGreaterThan(-1);
    expect(text.indexOf("Never force push")).toBeLessThan(text.indexOf("Use pnpm"));
    expect(text).toContain("Write short commit subjects");
  });

  it("gives only global memories outside a repository", async () => {
    const daemon = await seeded();
    const text = contextOf((await daemon.post(START, startBody(await dir()))).json) ?? "";
    expect(text).toContain("Write short commit subjects");
    expect(text).not.toContain("Use pnpm");
  });

  it("answers null when there is nothing to show", async () => {
    const daemon = await start();
    expect((await daemon.post(START, startBody(await repo()))).json).toEqual({ additionalContext: null });
  });

  it("marks memories surfaced once, and never as used", async () => {
    const daemon = await seeded();
    const cwd = await repo();
    await daemon.post(START, startBody(cwd));
    expect(await touchKinds(daemon.deps.store)).toEqual(["surfaced", "surfaced", "surfaced"]);
    await daemon.post(START, startBody(cwd, "s-2"));
    expect(await touchKinds(daemon.deps.store)).toHaveLength(3);
    const records = await daemon.deps.store.memories.contextCandidates([SCOPE, "global"], 10);
    const usage = await daemon.deps.store.usage.usage(records.map((record) => record.id));
    for (const record of records) {
      expect(usage.get(record.id)?.lastSurfacedAt).not.toBeNull();
      expect(usage.get(record.id)?.lastUsedAt).toBeNull();
    }
  });

  it("answers null at the deadline when the service is stuck", async () => {
    const daemon = await start({ services: { context: () => new Promise(() => undefined) } });
    const res = await daemon.post(START, startBody(await repo()));
    expect(res).toMatchObject({ status: 200, json: { additionalContext: null } });
  });
});
