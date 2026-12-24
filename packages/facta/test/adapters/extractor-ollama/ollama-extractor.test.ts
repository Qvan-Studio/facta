import { describe, expect, it, vi } from "vitest";
import { createOllamaExtractor } from "../../../src/adapters/extractor-ollama/ollama-extractor.ts";
import { EXTRACTION_JSON_SCHEMA } from "../../../src/adapters/extractor-shared/answer-schema.ts";
import { MAX_RESPONSE_BYTES } from "../../../src/adapters/extractor-shared/post-json.ts";
import { ExtractorError, type TranscriptSlice } from "../../../src/core/ports/index.ts";
import { factsAnswer, ollamaReply, useFakeLlm, type Reply } from "../../support/fake-llm-server.ts";

const slice: TranscriptSlice = {
  sessionId: "s-1",
  repoScope: "repo:acme/widgets",
  entries: [{ role: "user", text: "Use pnpm in this repo", uuid: null, timestamp: null }],
};
const FACT = { text: "Use pnpm in this repo", kind: "convention", scope: "repo", tags: [] };
const live = (): AbortSignal => new AbortController().signal;

const failure = async (run: Promise<unknown>): Promise<ExtractorError> => {
  const error = await run.then(() => null, (e: unknown) => e);
  expect(error).toBeInstanceOf(ExtractorError);
  return error as ExtractorError;
};

describe("Ollama extractor", () => {
  const fakeLlm = useFakeLlm();

  it("posts the schema to /api/chat and returns the validated facts", async () => {
    const llm = await fakeLlm();
    llm.reply(ollamaReply(factsAnswer(FACT)));
    const extractor = createOllamaExtractor({ baseUrl: `${llm.url}/`, model: "made-up:7b" });
    expect(extractor.id).toBe("ollama:made-up:7b");
    expect(await extractor.extract(slice, live())).toEqual([FACT]);
    const [request] = llm.requests;
    expect([request?.method, request?.path]).toEqual(["POST", "/api/chat"]);
    expect(request?.headers.authorization).toBeUndefined();
    expect(request?.body).toMatchObject({
      model: "made-up:7b",
      stream: false,
      format: EXTRACTION_JSON_SCHEMA,
      options: { temperature: 0, num_ctx: 16_384 },
      keep_alive: "5m",
    });
    expect(request?.raw).toContain("USER: Use pnpm in this repo");
  });

  it("drops an invalid fact from a usable answer, and takes an empty list as no facts", async () => {
    const llm = await fakeLlm();
    llm.reply(ollamaReply(factsAnswer(FACT, { text: "made-up bad" })), ollamaReply(factsAnswer()));
    const log = vi.fn();
    const extractor = createOllamaExtractor({ baseUrl: llm.url, model: "m", log });
    expect(await extractor.extract(slice, live())).toEqual([FACT]);
    expect(await extractor.extract(slice, live())).toEqual([]);
    expect(log.mock.calls).toEqual([["invalid_items", { dropped: 1 }]]);
  });

  it.each<[string, Reply, string]>([
    ["not JSON", ollamaReply("not json: made-up secret words"), "invalid_json"],
    ["not the schema's object", ollamaReply('{"memories":[]}'), "bad_envelope"],
    ["cut off at the token limit", ollamaReply(factsAnswer(FACT), "length"), "cut_off"],
  ])("fails on an answer that is %s, and reports counts only", async (_name, reply, event) => {
    const llm = await fakeLlm();
    llm.reply(reply);
    const log = vi.fn();
    const error = await failure(createOllamaExtractor({ baseUrl: llm.url, model: "m", log }).extract(slice, live()));
    expect([error.code, error.retryable]).toEqual(["unusable_answer", true]);
    expect(error.message).not.toContain("made-up secret");
    expect(log.mock.calls).toEqual([[event, { dropped: 0 }]]);
  });

  it.each<[string, Reply, string, number | null]>([
    ["400", { status: 400, body: { error: "made-up" } }, "bad_request", 400],
    ["401", { status: 401, body: {} }, "auth", 401],
    ["404", { status: 404, body: { error: "model not found" } }, "model_not_found", 404],
    ["429", { status: 429, body: {} }, "rate_limited", 429],
    ["500", { status: 500, body: {} }, "server_error", 500],
    ["503", { status: 503, body: {} }, "server_error", 503],
    ["a dropped connection", "close", "unreachable", null],
    ["a 200 that is not the API", { status: 200, body: "<html></html>" }, "bad_request", 200],
  ])("maps %s to %s", async (_name, reply, code, status) => {
    const llm = await fakeLlm();
    llm.reply(reply);
    const error = await failure(createOllamaExtractor({ baseUrl: llm.url, model: "m" }).extract(slice, live()));
    expect([error.code, error.status]).toEqual([code, status]);
    expect(llm.requests).toHaveLength(1); // the job runner retries, never the adapter
  });

  it("never follows a redirect, which would send the transcript somewhere else", async () => {
    const llm = await fakeLlm();
    const elsewhere = await fakeLlm();
    llm.reply({ status: 307, body: {}, headers: { location: `${elsewhere.url}/api/chat` } });
    const error = await failure(createOllamaExtractor({ baseUrl: llm.url, model: "m" }).extract(slice, live()));
    expect(error.code).toBe("bad_request");
    expect(elsewhere.requests).toHaveLength(0);
  });

  it("stops reading an answer that is larger than any real one", async () => {
    const llm = await fakeLlm();
    llm.reply(ollamaReply("x".repeat(MAX_RESPONSE_BYTES)));
    const error = await failure(createOllamaExtractor({ baseUrl: llm.url, model: "m" }).extract(slice, live()));
    expect([error.code, error.status]).toEqual(["bad_request", 200]);
  });

  it("maps a slow answer to timeout", async () => {
    const llm = await fakeLlm();
    llm.reply("hang");
    const extractor = createOllamaExtractor({ baseUrl: llm.url, model: "m", timeoutMs: 200 });
    expect((await failure(extractor.extract(slice, live()))).code).toBe("timeout");
  });

  it("lets the caller's abort through instead of calling it a model failure", async () => {
    const llm = await fakeLlm();
    llm.reply("hang");
    const stop = new AbortController();
    const running = createOllamaExtractor({ baseUrl: llm.url, model: "m" }).extract(slice, stop.signal);
    setTimeout(() => stop.abort(), 50);
    const error = await running.then(() => null, (e: unknown) => e);
    expect(error).not.toBeInstanceOf(ExtractorError);
    expect((error as Error).name).toBe("AbortError");
  });

  it("reports a server that is not listening as unreachable", async () => {
    const error = await failure(createOllamaExtractor({ baseUrl: "http://127.0.0.1:1", model: "m" }).extract(slice, live()));
    expect(error.code).toBe("unreachable");
  });
});
