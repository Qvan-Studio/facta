import { z } from "zod";
import type { Extractor } from "../../core/ports/index.ts";
import {
  EXTRACTION_JSON_SCHEMA,
  factsFromAnswer,
  unusableAnswer,
  type AnswerLog,
} from "../extractor-shared/answer-schema.ts";
import { postJson, unexpectedAnswer, withoutTrailingSlash } from "../extractor-shared/post-json.ts";
import { buildMessages } from "../extractor-shared/prompt.ts";

/*
 * Extraction with any OpenAI-compatible Chat Completions endpoint and the user's key, in strict
 * structured-output mode: https://developers.openai.com/api/docs/guides/structured-outputs
 */

const DEFAULT_TIMEOUT_MS = 60_000;

const ChoiceSchema = z.looseObject({
  message: z.looseObject({ content: z.string().nullish(), refusal: z.string().nullish() }),
  finish_reason: z.string().nullish(),
});
const ResponseSchema = z.looseObject({ choices: z.array(ChoiceSchema).min(1) });

/** `length` is the token limit; `content_filter` means content was left out. */
const CUT_OFF: readonly string[] = ["length", "content_filter"];

function factsFromChoice(choice: z.infer<typeof ChoiceSchema>, log: AnswerLog | undefined) {
  const { content, refusal } = choice.message;
  if (CUT_OFF.includes(choice.finish_reason ?? "")) throw unusableAnswer("cut_off", log);
  if ((refusal ?? "") !== "") throw unusableAnswer("refused", log);
  if ((content ?? null) === null) throw unusableAnswer("no_content", log);
  return factsFromAnswer(content as string, log);
}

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
      // No sampling settings: OpenAI's reasoning models answer 400 to a temperature.
      const body = { model: opts.model, messages: buildMessages(slice), response_format: responseFormat };
      const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
      const headers = { Authorization: `Bearer ${opts.apiKey}` };
      const answer = await postJson({ url, headers, body, signal, timeoutMs, fetch: opts.fetch ?? fetch });
      const choice = ResponseSchema.safeParse(answer).data?.choices[0];
      if (choice === undefined) throw unexpectedAnswer();
      return factsFromChoice(choice, opts.log);
    },
  };
}
