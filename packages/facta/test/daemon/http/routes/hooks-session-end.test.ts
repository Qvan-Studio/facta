import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { TranscriptJob } from "../../../../src/daemon/extraction-handoff.ts";
import { bearer } from "../../../helpers/http-client.ts";
import { useHookDaemons } from "./support.ts";

const END = "/hooks/session-end";

describe("POST /hooks/session-end", () => {
  const { start, repo, dir } = useHookDaemons();

  async function transcript(): Promise<string> {
    const path = join(await dir(), "s-1.jsonl");
    await writeFile(path, "{}\n");
    return path;
  }

  const body = (cwd: string, transcriptPath: string) => ({ sessionId: "s-1", cwd, transcriptPath, event: "session-end" });

  it("does not queue outside a repository", async () => {
    const daemon = await start();
    const res = await daemon.post(END, body(await dir(), await transcript()));
    expect(res).toMatchObject({ status: 202, json: { queued: false, reason: "not_a_repo" } });
  });

  it("does not queue a missing or relative transcript", async () => {
    const daemon = await start();
    const cwd = await repo();
    for (const path of [join(cwd, "gone.jsonl"), "s-1.jsonl"]) {
      expect((await daemon.post(END, body(cwd, path))).json).toEqual({ queued: false, reason: "invalid_transcript" });
    }
  });

  it("says disabled while extraction is off", async () => {
    const daemon = await start();
    const res = await daemon.post(END, body(await repo(), await transcript()));
    expect(res).toMatchObject({ status: 202, json: { queued: false, reason: "disabled" } });
  });

  it("hands the job over with the repository scope and the path only", async () => {
    const jobs: TranscriptJob[] = [];
    const daemon = await start({ handoff: { submit: async (job) => (jobs.push(job), "queued") } });
    const cwd = await repo();
    const path = await transcript();
    const res = await daemon.post(END, { ...body(cwd, path), event: "stop", reason: "other" });
    expect(res).toMatchObject({ status: 202, json: { queued: true } });
    expect(jobs).toEqual([
      {
        sessionId: "s-1",
        transcriptPath: path,
        repoScope: "repo:acme/widgets",
        repoRoot: cwd,
        event: "stop",
        reason: "other",
        at: "2026-01-01T00:00:00.000Z",
      },
    ]);
  });
});

describe("the hook routes are guarded", () => {
  const { start } = useHookDaemons();

  it.each(["/hooks/session-start", "/hooks/prompt", "/hooks/session-end"])("%s needs the token and our own Origin", async (path) => {
    const daemon = await start();
    expect((await daemon.post(path, {}, {})).status).toBe(401);
    const foreign = await daemon.post(path, {}, { ...bearer(daemon.token), origin: "https://evil.example" });
    expect(foreign.status).toBe(403);
    // Both are refused above; with the right token the route exists and validates the body.
    expect((await daemon.post(path, {})).status).toBe(400);
  });
});
