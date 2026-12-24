import { z } from "zod";
import type { Extractor } from "../../core/ports/index.ts";
import { EXTRACTION_JSON_SCHEMA, factsFromAnswer, type AnswerLog } from "../extractor-shared/answer-schema.ts";
import { postJson, unexpectedAnswer, withoutTrailingSlash } from "../extractor-shared/post-json.ts";
import { buildMessages } from "../extractor-shared/prompt.ts";

/*
 * Extraction with any OpenAI-compatible Chat Completions endpoint and the user's key, in strict
 * structured-output mode: https://developers.openai.com/api/docs/guides/structured-outputs
 */

const DEFAULT_TIMEOUT_MS = 60_000;

const ResponseSchema = z.looseObject({
  choices: z
    .array(z.looseObject({ message: z.looseObject({ content: z.string().nullish(), refusal: z.string().nullish() }) }))
    .min(1),
});

export interface OpenAiCompatibleExtractorOptions {
  readonly baseUrl: string;
  readonly model: string;
  readonly apiKey: string; // from the environment; never stored
  readonly timeoutMs?: number;
  readonly fetch?: typeof globalThis.fetch;
  readonly log?: AnswerLog;
}

const responseFormat = {
  type: "json_schema",
  json_schema: { name: "facta_facts", strict: true, schema: EXTRACTION_JSON_SCHEMA },
} as const;

export function createOpenAiCompatibleExtractor(opts: OpenAiCompatibleExtractorOptions): Extractor {
  const url = `${withoutTrailingSlash(opts.baseUrl)}/chat/completions`;
  return {
    id: `openai-compatible:${opts.model}`,
    async extract(slice, signal) {
      const body = { model: opts.model, messages: buildMessages(slice), temperature: 0, response_format: responseFormat };
      const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
      const headers = { Authorization: `Bearer ${opts.apiKey}` };
      const answer = await postJson({ url, headers, body, signal, timeoutMs, fetch: opts.fetch ?? fetch });
      const message = ResponseSchema.safeParse(answer).data?.choices[0]?.message;
      if (message === undefined) throw unexpectedAnswer();
      if ((message.refusal ?? "") !== "" || (message.content ?? null) === null) return [];
      return factsFromAnswer(message.content as string, opts.log);
    },
  };
}
