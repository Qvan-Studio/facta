import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFakeEmbedder } from "../../../src/adapters/embedder-fake/fake-embedder.ts";
import { openSqliteExtractionQueue } from "../../../src/adapters/sqlite/extraction-queue.ts";
import type { TranscriptJob } from "../../../src/daemon/extraction-handoff.ts";
import type { LogFields, Logger } from "../../../src/daemon/log.ts";
import { wireDaemon, type DaemonRuntime } from "../../../src/daemon/wire.ts";
import { FactaConfigSchema } from "../../../src/home/config.ts";
import { factaPaths, type FactaPaths } from "../../../src/home/paths.ts";
import { ensurePrivateDir } from "../../../src/home/secure-fs.ts";
import { factsAnswer, ollamaReply, openAiReply, useFakeLlm } from "../../support/fake-llm-server.ts";

const FACT = { text: "Use pnpm in this repo", kind: "convention", scope: "repo", tags: [] };
const KEY = "made-up" + "-" + "k".repeat(24);

describe("wireDaemon with extraction", () => {
  const fakeLlm = useFakeLlm();
  const dirs: string[] = [];
  const runtimes: DaemonRuntime[] = [];
  const entries: string[] = [];
  const record = (msg: string, fields?: LogFields): void => void entries.push(JSON.stringify({ msg, fields }));
  const log: Logger = { debug: record, info: record, warn: record, error: record, child: () => log };

  afterEach(async () => {
    await Promise.all(runtimes.splice(0).map((r) => r.close()));
    await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
    entries.length = 0;
  });

  async function tempDir(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), "f-"));
    dirs.push(dir);
    return dir;
  }

  async function home(): Promise<FactaPaths> {
    const paths = factaPaths({ FACTA_HOME: await tempDir() });
    await ensurePrivateDir(paths.home);
    return paths;
  }

  async function wire(extraction: Record<string, unknown> | undefined, env: NodeJS.ProcessEnv = {}, at?: FactaPaths) {
    const paths = at ?? (await home());
    const transcripts = await tempDir();
    const config = FactaConfigSchema.parse(
      extraction === undefined ? {} : { extraction: { transcriptRoots: [transcripts], ...extraction } },
    );
    const overrides = { embedder: createFakeEmbedder(), env, userHome: await tempDir() };
    const runtime = await wireDaemon({ paths, config, log, overrides });
    runtimes.push(runtime);
    const transcriptPath = join(transcripts, "s-1.jsonl");
    const line = { type: "user", entrypoint: "cli", message: { role: "user", content: "Use pnpm in this repo, please." } };
    await writeFile(transcriptPath, `${JSON.stringify(line)}\n`);
    const job: TranscriptJob = {
      sessionId: "s-1", transcriptPath, repoScope: "repo:acme/widgets", repoRoot: "/work/widgets",
      event: "session-end", at: "2026-01-01T00:00:00.000Z",
    };
    return { runtime, job };
  }

  const saved = async (runtime: DaemonRuntime): Promise<string[]> =>
    (await runtime.deps.store.memories.heads({}, { limit: 10 })).items.map((m) => m.content?.text ?? "");

  it("is off by default: the handoff skips and there is no status block", async () => {
    const { runtime, job } = await wire(undefined);
    expect(await runtime.handoff.submit(job)).toBe("skipped");
    expect(runtime.extractionStatus).toBeUndefined();
    const off = await wire({ enabled: false });
    expect(await off.runtime.handoff.submit(off.job)).toBe("skipped");
    expect(off.runtime.extractionStatus).toBeUndefined();
  });

  it("deletes old finished jobs at start even while extraction is off, and keeps the rest", async () => {
    const paths = await home();
    const queue = await openSqliteExtractionQueue({ path: paths.db });
    const add = (sessionId: string, id: string) =>
      queue.enqueue({
        id, sessionId, transcriptPath: "/work/t.jsonl", repoScope: "global", repoRoot: "/work", notBefore: 0, now: 0,
      });
    const finish = async (sessionId: string, id: string, finishedAt: number): Promise<void> => {
      await add(sessionId, id);
      await queue.claimNext(finishedAt);
      await queue.complete(id, { entriesDone: 0, factsSaved: 0, skipReason: null, now: finishedAt });
    };
    await finish("old", "0190a000-0000-7000-8000-000000000001", Date.now() - 31 * 86_400_000);
    await finish("recent", "0190a000-0000-7000-8000-000000000002", Date.now() - 86_400_000);
    await add("waiting", "0190a000-0000-7000-8000-000000000003");
    await wire(undefined, {}, paths);
    expect(await queue.counts(0)).toMatchObject({ done: 1, queued: 1 });
    await queue.close();
  });

  it("extracts a handed-off session with the local model and reports it", async () => {
    const llm = await fakeLlm();
    llm.reply(ollamaReply(factsAnswer(FACT)));
    const { runtime, job } = await wire({ enabled: true, baseUrl: llm.url });
    expect(await runtime.handoff.submit(job)).toBe("queued");
    await vi.waitFor(async () => expect((await runtime.extractionStatus?.())?.doneLast30Days).toBe(1));
    expect(await saved(runtime)).toEqual([FACT.text]);
    expect(await runtime.extractionStatus?.()).toEqual({
      enabled: true, provider: "ollama", model: "qwen2.5:7b-instruct", apiKeyPresent: false,
      queued: 0, running: 0, failed: 0, doneLast30Days: 1, lastErrorCode: null,
    });
    expect(entries.join()).not.toContain("pnpm");
    expect(entries.join()).not.toContain("are sent to"); // loopback
  });

  it("reads the key from the named variable and never logs it", async () => {
    const llm = await fakeLlm();
    llm.reply(openAiReply(factsAnswer(FACT)));
    const config = { enabled: true, provider: "openai-compatible", baseUrl: llm.url, model: "m", apiKeyEnv: "EXAMPLE_KEY" };
    const { runtime, job } = await wire(config, { EXAMPLE_KEY: `${KEY}\n` });
    await runtime.handoff.submit(job);
    await vi.waitFor(async () => expect(await saved(runtime)).toEqual([FACT.text]));
    expect(llm.requests[0]?.headers.authorization).toBe(`Bearer ${KEY}`);
    expect((await runtime.extractionStatus?.())?.apiKeyPresent).toBe(true);
    expect(entries.join()).not.toContain(KEY);
  });

  it("fails the job with missing_api_key, sending nothing, when the variable is empty", async () => {
    const llm = await fakeLlm();
    const config = { enabled: true, provider: "openai-compatible", baseUrl: llm.url, model: "m", apiKeyEnv: "EXAMPLE_KEY" };
    const { runtime, job } = await wire(config, { EXAMPLE_KEY: "  " });
    await runtime.handoff.submit(job);
    await vi.waitFor(async () => expect((await runtime.extractionStatus?.())?.failed).toBe(1));
    expect(await runtime.extractionStatus?.()).toMatchObject({ apiKeyPresent: false, lastErrorCode: "missing_api_key" });
    expect(llm.requests).toHaveLength(0);
  });

  it("says once at start where transcripts go when the endpoint is not on this machine", async () => {
    await wire({ enabled: true, baseUrl: "http://models.example.com:11434/path" });
    const said = entries.filter((e) => e.includes("are sent to"));
    expect(said).toHaveLength(1);
    expect(said[0]).toContain("http://models.example.com:11434");
    expect(said[0]).not.toContain("/path");
  });

  it("closes while a model request is still open", async () => {
    const llm = await fakeLlm();
    llm.reply("hang");
    const { runtime, job } = await wire({ enabled: true, baseUrl: llm.url });
    await runtime.handoff.submit(job);
    await vi.waitFor(() => expect(llm.requests).toHaveLength(1));
    await runtimes.pop()?.close();
  });
});
