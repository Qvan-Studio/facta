import { describe, expect, it } from "vitest";
import { createOpenAiCompatibleExtractor } from "../../../src/adapters/extractor-openai-compatible/openai-compatible-extractor.ts";
import { EXTRACTION_JSON_SCHEMA } from "../../../src/adapters/extractor-shared/answer-schema.ts";
import { ExtractorError, type TranscriptSlice } from "../../../src/core/ports/index.ts";
import { factsAnswer, openAiReply, useFakeLlm, type Reply } from "../../support/fake-llm-server.ts";

const slice: TranscriptSlice = {
  sessionId: "s-1",
  repoScope: "repo:acme/widgets",
  entries: [{ role: "user", text: "Use pnpm in this repo", uuid: null, timestamp: null }],
};
const FACT = { text: "Use pnpm in this repo", kind: "convention", scope: "repo", tags: [] };
const live = (): AbortSignal => new AbortController().signal;
/** Made up; built by concatenation so no scanner reads it as a key. */
const KEY = "made-up" + "-" + "k".repeat(24);

describe("OpenAI-compatible extractor", () => {
  const fakeLlm = useFakeLlm();
  const extractorAt = (url: string) => createOpenAiCompatibleExtractor({ baseUrl: `${url}/v1/`, model: "made-up-1", apiKey: KEY });

  it("posts a strict json_schema request with the key in Authorization only", async () => {
    const llm = await fakeLlm();
    llm.reply(openAiReply(factsAnswer(FACT)));
    const extractor = extractorAt(llm.url);
    expect(extractor.id).toBe("openai-compatible:made-up-1");
    expect(await extractor.extract(slice, live())).toEqual([FACT]);
    const [request] = llm.requests;
    expect([request?.method, request?.path]).toEqual(["POST", "/v1/chat/completions"]);
    expect(request?.headers.authorization).toBe(`Bearer ${KEY}`);
    expect(request?.headers["content-type"]).toBe("application/json");
    expect(request?.raw).not.toContain(KEY);
    expect(request?.path).not.toContain(KEY);
    expect(request?.body).toMatchObject({
      model: "made-up-1",
      response_format: { type: "json_schema", json_schema: { name: "facta_facts", strict: true, schema: EXTRACTION_JSON_SCHEMA } },
    });
    // Reasoning models refuse sampling settings, so only these are sent.
    expect(Object.keys(request?.body as object).sort()).toEqual(["messages", "model", "response_format"]);
  });

  it.each([
    ["a refusal", openAiReply(factsAnswer(FACT), "I will not")],
    ["without content", openAiReply(null)],
    ["not JSON", openAiReply("Sure! Here are the facts")],
    ["cut off at the token limit", openAiReply(factsAnswer(FACT), null, "length")],
    ["cut by a content filter", openAiReply(factsAnswer(FACT), null, "content_filter")],
  ])("fails on an answer that is %s", async (_name, reply) => {
    const llm = await fakeLlm();
    llm.reply(reply);
    await expect(extractorAt(llm.url).extract(slice, live())).rejects.toMatchObject({ code: "unusable_answer" });
  });

  it("takes an empty list as no facts", async () => {
    const llm = await fakeLlm();
    llm.reply(openAiReply(factsAnswer()));
    expect(await extractorAt(llm.url).extract(slice, live())).toEqual([]);
  });

  it.each<[number, string]>([
    [400, "bad_request"], [401, "auth"], [403, "auth"], [404, "model_not_found"],
    [422, "bad_request"], [429, "rate_limited"], [500, "server_error"], [502, "server_error"],
  ])("maps %i to %s, keeping the response body and the key out of the error", async (status, code) => {
    const llm = await fakeLlm();
    llm.reply({ status, body: { error: { message: "echo: Use pnpm in this repo" } } } satisfies Reply);
    const error = await extractorAt(llm.url).extract(slice, live()).then(() => null, (e: unknown) => e);
    expect(error).toBeInstanceOf(ExtractorError);
    expect((error as ExtractorError).code).toBe(code);
    const dumped = `${(error as Error).message} ${(error as Error).stack ?? ""} ${String((error as Error).cause)}`;
    expect(dumped).not.toContain("pnpm");
    expect(dumped).not.toContain(KEY);
  });

  it("answers bad_request for a 200 without choices", async () => {
    const llm = await fakeLlm();
    llm.reply({ status: 200, body: { choices: [] } });
    await expect(extractorAt(llm.url).extract(slice, live())).rejects.toMatchObject({ code: "bad_request" });
  });

  it("keeps a key that is not a legal header out of the error", async () => {
    const llm = await fakeLlm();
    const bad = `${KEY}\nx`;
    const extractor = createOpenAiCompatibleExtractor({ baseUrl: llm.url, model: "m", apiKey: bad });
    const error = await extractor.extract(slice, live()).then(() => null, (e: unknown) => e);
    expect(error).toBeInstanceOf(ExtractorError);
    expect(`${(error as Error).message} ${String((error as Error).cause)}`).not.toContain(KEY);
  });
});
