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
import { ENTRY_MAX_CHARS } from "../../src/core/extraction/slice.ts";
import { ExtractorError, type CandidateFact, type ExtractorErrorCode, type TranscriptSlice } from "../../src/core/ports/index.ts";
import { redactSecrets } from "../../src/core/redact.ts";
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
  const fakeLlm = useFakeLlm();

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

  it("revises a memory an agent saved instead of duplicating it", async () => {
    const world = await makeWorld();
    const agent = { text: PNPM.text, scope: SCOPE, source: "agent" } as const;
    const first = await world.service.remember({ agent: "cli" }, agent);
    world.script = [[PNPM]];
    await world.enqueue();
    await world.run();
    const memories = await world.memories();
    expect(memories).toHaveLength(1);
    expect(memories[0]?.id).not.toBe(first.id);
  });

  it("counts only saved facts, and leaves a memory the user wrote alone on every run", async () => {
    const world = await makeWorld();
    const first = await world.service.remember({ agent: "cli" }, { text: PNPM.text, scope: SCOPE, source: "manual" });
    const other: CandidateFact = { ...PNPM, text: "Release on Tuesdays after the standup" };
    const saved: number[] = [];
    const deps: ExtractSessionDeps = {
      ...world.deps,
      queue: {
        ...world.deps.queue,
        complete: (id, result) => (saved.push(result.factsSaved), world.deps.queue.complete(id, result)),
      },
    };
    const signal = new AbortController().signal;
    for (const line of ["Release on Tuesdays.", "Still on Tuesdays."]) {
      world.script = [[PNPM, other]];
      world.lines = [...world.lines, userLine(line)];
      await world.enqueue();
      expect(await runNextExtractionJob(deps, signal)).toBe("done");
    }
    expect(saved).toEqual([1, 1]);
    const memories = await world.memories();
    expect(memories.map((m) => m.text).sort()).toEqual([other.text, PNPM.text].sort());
    expect(memories.find((m) => m.text === PNPM.text)?.id).toBe(first.id);
    const done = world.logs.filter((line) => line.includes("job_done"));
    expect(done.map((line) => JSON.parse(line) as unknown)).toEqual(
      Array.from({ length: 2 }, () => ({ event: "job_done", jobId: JOB_ID, factsSaved: 1, keptUserMemory: 1 })),
    );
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

  it("extracts what was added when the session ends while its job is running", async () => {
    const world = await makeWorld();
    const lastWords = "One last decision: release on Tuesdays.";
    let ended = false;
    const deps: ExtractSessionDeps = {
      ...world.deps,
      extractor: {
        id: "slow",
        extract: async (slice) => {
          world.calls.push(slice);
          if (!ended) {
            ended = true;
            world.lines = [...world.lines, userLine(lastWords)];
            await world.enqueue(); // the session-end handoff, during the request
          }
          return [];
        },
      },
    };
    await world.enqueue();
    const signal = new AbortController().signal;
    expect(await runNextExtractionJob(deps, signal)).toBe("done");
    expect(await runNextExtractionJob(deps, signal)).toBe("done");
    expect(world.calls[1]?.entries.map((e) => e.text)).toEqual([lastWords]);
    expect(await runNextExtractionJob(deps, signal)).toBe("idle");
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

  it("never counts entries as done while the answers are unusable, so a later handoff sends them again", async () => {
    const llm = await fakeLlm();
    const world = await makeWorld();
    const deps = { ...world.deps, extractor: createOllamaExtractor({ baseUrl: llm.url, model: "made-up" }) };
    const run = () => runNextExtractionJob(deps, new AbortController().signal);
    llm.reply(...Array.from({ length: 4 }, () => ollamaReply("Sure! Here are the facts")));
    await world.enqueue();
    for (const delay of RETRY_DELAYS_MS) {
      expect(await run()).toBe("retry");
      world.now += delay;
    }
    expect(await run()).toBe("failed");
    expect(await counts(world)).toMatchObject({ failed: 1, done: 0, lastErrorCode: "unusable_answer" });
    llm.reply(ollamaReply(factsAnswer(PNPM)));
    await world.enqueue();
    expect(await run()).toBe("done");
    const sent = (i: number): unknown => llm.requests[i]?.body;
    expect(sent(4)).toEqual(sent(0));
    expect(await world.memories()).toHaveLength(1);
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
      memory: { rememberExtracted: (ctx, input) => (handed.push(input), world.service.rememberExtracted(ctx, input)) },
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

  /** The user message of the one request, decoded from the body as the model reads it. */
  async function sentFor(...prompts: readonly string[]): Promise<string> {
    const llm = await fakeLlm();
    llm.reply(ollamaReply(factsAnswer()));
    const world = await makeWorld(prompts.map(userLine));
    const deps: ExtractSessionDeps = { ...world.deps, extractor: createOllamaExtractor({ baseUrl: llm.url, model: "m" }) };
    await world.enqueue();
    expect(await runNextExtractionJob(deps, new AbortController().signal)).toBe("done");
    const body = JSON.parse(llm.requests[0]?.raw ?? "") as { messages: { role: string; content: string }[] };
    return body.messages.find((message) => message.role === "user")?.content ?? "";
  }

  // Made up, and built by concatenation so no scanner reads it as a credential.
  const PASSPHRASE = ["correct", "horse", "made", "up"].join("-");
  const KEY_SHAPE = "AKIA" + "Q".repeat(16);
  const HEAD_CHARS = ENTRY_MAX_CHARS - " …[truncated]".length; // what a cut entry keeps
  /** Filler that puts `at` characters of `rest` in front of the cut. */
  const endingAtCut = (rest: string, at: number): string => "x".repeat(HEAD_CHARS - at - 1) + " " + rest;

  it.each([
    ["an indented value on the next line", `my staging config has\npassword:\n    ${PASSPHRASE}\nplease deploy`],
    ["a value after many blank lines", `password:\r\n\r\n\t\t\t\t\t${PASSPHRASE}`],
    ["a value after a Unicode line separator", `api_key =\u2028        ${PASSPHRASE}`],
  ])("redacts %s in the form in which it is sent", async (_name, prompt) => {
    const sent = await sentFor(prompt);
    expect(sent).not.toContain(PASSPHRASE);
    expect(sent).toContain("[REDACTED:assignment]");
    expect(redactSecrets(sent).redactions).toEqual([]);
  });

  it("redacts in the sent form before slicing, so a cut cannot leave the start of a value", async () => {
    const assignment = "password:\n    ";
    // Three characters of the value are in front of the cut: too few for any pattern to match.
    const sent = await sentFor(endingAtCut(`${assignment}${PASSPHRASE} and more`, "password: ".length + 3));
    expect(sent).toContain("…[truncated]");
    expect(sent).not.toContain(PASSPHRASE.slice(0, 3));
    expect(redactSecrets(sent).redactions).toEqual([]);
  });

  it("redacts a credential shape that only a cut creates", async () => {
    const sent = await sentFor(endingAtCut(`${KEY_SHAPE}suffix and more`, KEY_SHAPE.length));
    expect(sent).toContain("…[truncated]");
    expect(sent).not.toContain(KEY_SHAPE);
    expect(redactSecrets(sent).redactions).toEqual([]);
  });

  it("redacts the reply to an entry that ends in a secret-named key, and keeps who is speaking", async () => {
    const sent = await sentFor("I need the staging password:", PASSPHRASE);
    expect(sent).not.toContain(PASSPHRASE);
    expect(sent).toContain("USER: I need the staging password:\nUSER: [REDACTED:assignment]");
  });

  it("does so when the key was in an entry an earlier run already extracted", async () => {
    const llm = await fakeLlm();
    llm.reply(ollamaReply(factsAnswer()));
    llm.reply(ollamaReply(factsAnswer()));
    const world = await makeWorld([userLine("I need the staging password:")]);
    const deps: ExtractSessionDeps = { ...world.deps, extractor: createOllamaExtractor({ baseUrl: llm.url, model: "m" }) };
    const run = async (): Promise<void> => {
      await world.enqueue();
      expect(await runNextExtractionJob(deps, new AbortController().signal)).toBe("done");
    };
    await run();
    world.lines = [userLine("I need the staging password:"), userLine(PASSPHRASE)];
    await run();
    expect(llm.requests).toHaveLength(2);
    expect(llm.requests[1]?.raw).not.toContain(PASSPHRASE);
  });
});
