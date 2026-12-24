import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { createOllamaExtractor } from "../../src/adapters/extractor-ollama/ollama-extractor.ts";
import { createMemoryExtractionQueue } from "../../src/adapters/memory/extraction-queue.ts";
import {
  RETRY_DELAYS_MS,
  runNextExtractionJob,
  TranscriptReadError,
  type ExtractSessionDeps,
  type TranscriptReadCode,
} from "../../src/app/extract-session.ts";
import { ExtractorError, type CandidateFact, type ExtractorErrorCode, type TranscriptSlice } from "../../src/core/ports/index.ts";
import { fakeGithubToken } from "../contract/memory-service/harness.ts";
import { factsAnswer, ollamaReply, useFakeLlm } from "../support/fake-llm-server.ts";
import { makeService } from "./support.ts";

const T0 = 1_700_000_000_000;
const SCOPE = "repo:acme/widgets" as const;
const JOB_ID = "0190a000-0000-7000-8000-000000000001";
const PNPM: CandidateFact = { text: "Use pnpm in this repo", kind: "convention", scope: "repo", tags: ["build"] };

const fixture = async (name: string): Promise<string[]> =>
  (await readFile(new URL(`../fixtures/transcripts/${name}.jsonl`, import.meta.url), "utf8")).split("\n");

const userLine = (text: string): string =>
  JSON.stringify({ type: "user", entrypoint: "cli", message: { role: "user", content: text } });

type Step = readonly CandidateFact[] | Error;

interface World {
  readonly deps: ExtractSessionDeps;
  readonly calls: TranscriptSlice[];
  readonly logs: string[];
  readonly service: ReturnType<typeof makeService>["service"];
  readonly store: ReturnType<typeof makeService>["deps"]["store"];
  lines: readonly string[];
  now: number;
  script: Step[];
  run(): ReturnType<typeof runNextExtractionJob>;
  enqueue(repoRoot?: string): Promise<unknown>;
  memories(): Promise<readonly { readonly text: string; readonly id: string }[]>;
}

async function makeWorld(lines?: readonly string[]): Promise<World> {
  const { service, deps: app } = makeService();
  const queue = createMemoryExtractionQueue();
  const calls: TranscriptSlice[] = [];
  const logs: string[] = [];
  const world: World = {
    calls,
    logs,
    service,
    store: app.store,
    lines: lines ?? (await fixture("interactive")),
    now: T0,
    script: [],
    deps: {
      queue,
      extractor: {
        id: "scripted",
        extract: async (slice) => {
          calls.push(slice);
          const step = world.script.shift() ?? [];
          if (step instanceof Error) throw step;
          return step;
        },
      },
      readTranscriptLines: async () => world.lines,
      memory: service,
      now: () => world.now,
      log: (event, fields) => void logs.push(JSON.stringify({ event, ...fields })),
    },
    run: () => runNextExtractionJob(world.deps, new AbortController().signal),
    enqueue: (repoRoot = "/work/widgets") =>
      queue.enqueue({
        id: JOB_ID, sessionId: "session-1", transcriptPath: "/work/session-1.jsonl",
        repoScope: SCOPE, repoRoot, notBefore: world.now, now: world.now,
      }),
    memories: async () =>
      (await app.store.memories.heads({}, { limit: 200 })).items.map((m) => ({ text: m.content?.text ?? "", id: m.id })),
  };
  return world;
}

const counts = (world: World) => world.deps.queue.counts(0);

describe("runNextExtractionJob", () => {
  it("is idle with nothing to claim, and reads nothing", async () => {
    const world = await makeWorld();
    let reads = 0;
    const deps = { ...world.deps, readTranscriptLines: async () => ((reads += 1), []) };
    expect(await runNextExtractionJob(deps, new AbortController().signal)).toBe("idle");
    expect(reads).toBe(0);
  });

  it("saves each fact as extracted, with the session as its origin", async () => {
    const world = await makeWorld();
    world.script = [[PNPM]];
    await world.enqueue();
    expect(await world.run()).toBe("done");
    const [memory] = await world.memories();
    const record = await world.store.memories.get(memory?.id ?? "");
    expect(record).toMatchObject({
      source: "extracted",
      content: { text: PNPM.text, scope: SCOPE, kind: "convention", origin: { agent: "claude-code", sessionId: "session-1" } },
    });
    expect(await counts(world)).toMatchObject({ done: 1, failed: 0 });
  });

  it("revises an existing memory instead of duplicating it", async () => {
    const world = await makeWorld();
    const manual = { text: PNPM.text, scope: SCOPE, source: "manual" } as const;
    const first = await world.service.remember({ agent: "cli" }, manual);
    world.script = [[PNPM]];
    await world.enqueue();
    await world.run();
    const memories = await world.memories();
    expect(memories).toHaveLength(1);
    expect(memories[0]?.id).not.toBe(first.id);
  });

  it("sends only user prompts and assistant prose to the model", async () => {
    const world = await makeWorld();
    await world.enqueue();
    await world.run();
    expect(world.calls[0]?.entries.map((e) => e.text)).toEqual([
      "Use pnpm in this repo, we decided that last week.",
      "Understood: pnpm it is.",
      "The notes file holds nothing to act on.",
    ]);
  });

  it.each([
    ["a scripted session", "scripted", "/work/widgets", "non_interactive"],
    ["a session outside a repository", "interactive", "", "outside_git_repo"],
  ])("skips %s without a model call", async (_name, file, repoRoot, reason) => {
    const world = await makeWorld(await fixture(file));
    await world.enqueue(repoRoot);
    expect(await world.run()).toBe("done");
    expect(world.calls).toEqual([]);
    expect(world.logs.join()).toContain(reason);
    expect((await world.enqueue()) as object).toMatchObject({ entriesDone: 0 });
  });

  it("fails closed when no record names an entrypoint", async () => {
    const world = await makeWorld([JSON.stringify({ type: "user", message: { role: "user", content: "hello there" } })]);
    await world.enqueue();
    expect(await world.run()).toBe("done");
    expect(world.calls).toEqual([]);
  });

  it("skips a session whose records are all non-interactive after an interactive first record", async () => {
    const world = await makeWorld([JSON.stringify({ type: "summary", entrypoint: "cli" }), ...(await fixture("scripted"))]);
    await world.enqueue();
    await world.run();
    expect(world.calls).toEqual([]);
    expect(world.logs.join()).toContain("non_interactive");
  });

  it("sends only the new entries when the session is handed off again", async () => {
    const world = await makeWorld();
    await world.enqueue();
    await world.run();
    world.lines = [...world.lines, userLine("Also: run the tests with vitest.")];
    await world.enqueue();
    await world.run();
    expect(world.calls).toHaveLength(2);
    expect(world.calls[1]?.entries.map((e) => e.text)).toEqual(["Also: run the tests with vitest."]);
    await world.enqueue();
    expect(await world.run()).toBe("done");
    expect(world.calls).toHaveLength(2);
    expect(world.logs.join()).toContain("no_new_entries");
  });

  it("saves nothing until every slice succeeded, so a retry never saves twice", async () => {
    const long = (label: string): string => userLine(`${label} ${"word ".repeat(790)}`);
    const world = await makeWorld(Array.from({ length: 8 }, (_, i) => long(`entry-${i}`)));
    world.script = [[PNPM], new ExtractorError("server_error", 500, "made up")];
    await world.enqueue();
    expect(await world.run()).toBe("retry");
    expect(world.calls).toHaveLength(2);
    expect(await world.memories()).toEqual([]);
    world.script = [[PNPM], [PNPM]];
    world.now += RETRY_DELAYS_MS[0];
    expect(await world.run()).toBe("done");
    expect(await world.memories()).toHaveLength(1);
  });

  it("retries after 1, 5 and 30 minutes, then fails", async () => {
    const world = await makeWorld();
    const down = new ExtractorError("unreachable", null, "made up");
    world.script = [down, down, down, down];
    await world.enqueue();
    for (const delay of [60_000, 300_000, 1_800_000]) {
      expect(await world.run()).toBe("retry");
      world.now += delay - 1;
      expect(await world.run()).toBe("idle");
      world.now += 1;
    }
    expect(await world.run()).toBe("failed");
    expect(await counts(world)).toMatchObject({ failed: 1, queued: 0, lastErrorCode: "unreachable" });
  });

  it.each<ExtractorErrorCode>(["auth", "model_not_found", "bad_request", "missing_api_key"])("fails at once on %s", async (code) => {
    const world = await makeWorld();
    world.script = [new ExtractorError(code, null, "made up")];
    await world.enqueue();
    expect(await world.run()).toBe("failed");
    expect(await counts(world)).toMatchObject({ failed: 1, lastErrorCode: code });
  });

  it.each<TranscriptReadCode>(["transcript_missing", "transcript_outside_root", "transcript_too_large"])(
    "fails at once on %s, without a model call",
    async (code) => {
      const world = await makeWorld();
      await world.enqueue();
      const deps = { ...world.deps, readTranscriptLines: async () => Promise.reject(new TranscriptReadError(code)) };
      expect(await runNextExtractionJob(deps, new AbortController().signal)).toBe("failed");
      expect(await counts(world)).toMatchObject({ lastErrorCode: code });
      expect(world.calls).toEqual([]);
    },
  );

  it("fails a job on an unexpected error instead of leaving it running", async () => {
    const world = await makeWorld();
    world.script = [new Error("made up: Use pnpm")];
    await world.enqueue();
    expect(await world.run()).toBe("failed");
    expect(await counts(world)).toMatchObject({ running: 0, failed: 1, lastErrorCode: "internal_error" });
    expect(world.logs.join()).not.toContain("pnpm");
  });

  it("leaves the job running when the daemon is stopping, for the next start to queue again", async () => {
    const world = await makeWorld();
    const stop = new AbortController();
    const deps: ExtractSessionDeps = {
      ...world.deps,
      extractor: { id: "x", extract: async () => (stop.abort(), Promise.reject(stop.signal.reason)) },
    };
    await world.enqueue();
    expect(await runNextExtractionJob(deps, stop.signal)).toBe("idle");
    expect(await counts(world)).toMatchObject({ running: 1, failed: 0 });
  });
});

describe("runNextExtractionJob against a model endpoint", () => {
  const fakeLlm = useFakeLlm();

  it("keeps tool output, thinking and secrets out of the request, and secrets out of memory and logs", async () => {
    const llm = await fakeLlm();
    const token = fakeGithubToken();
    const world = await makeWorld([...(await fixture("interactive")), userLine(`My token is ${token}, keep it.`)]);
    llm.reply(ollamaReply(factsAnswer(PNPM, { ...PNPM, text: `CI signs releases with ${token} always`, tags: [] })));
    // The memory service redacts too, so watch what it is handed, not only what it stored.
    const handed: unknown[] = [];
    const deps: ExtractSessionDeps = {
      ...world.deps,
      extractor: createOllamaExtractor({ baseUrl: llm.url, model: "m" }),
      memory: { remember: (ctx, input) => (handed.push(input), world.service.remember(ctx, input)) },
    };
    await world.enqueue();
    expect(await runNextExtractionJob(deps, new AbortController().signal)).toBe("done");

    const sent = llm.requests[0]?.raw ?? "";
    expect(sent).toContain("Use pnpm in this repo");
    expect(sent).toContain("[REDACTED:github_token]");
    for (const absent of ["TOOL-MARKER", "hunter2", "THINKING-MARKER", "cat notes.txt", token]) {
      expect(sent).not.toContain(absent);
    }
    const saved = (await world.memories()).map((m) => m.text);
    expect(saved).toHaveLength(2);
    expect(handed).toHaveLength(2);
    expect(JSON.stringify(handed)).not.toContain(token);
    expect(JSON.stringify(saved)).not.toContain(token);
    expect(world.logs.join()).not.toContain(token);
    expect(world.logs.join()).not.toContain("pnpm");
  });
});
