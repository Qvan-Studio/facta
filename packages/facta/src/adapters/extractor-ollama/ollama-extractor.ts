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

/* Extraction with a local Ollama model: https://docs.ollama.com/api/chat */

const DEFAULT_TIMEOUT_MS = 120_000; // local models are slow
/** Ollama's default context is 4k tokens below 24 GiB of VRAM, and it cuts a longer prompt
 *  without an error. A full slice needs more (https://docs.ollama.com/context-length). */
export const OLLAMA_NUM_CTX = 16_384;

const ResponseSchema = z.looseObject({
  message: z.looseObject({ content: z.string() }),
  done_reason: z.string().nullish(), // "length" when the answer hit a token limit
});

export interface OllamaExtractorOptions {
  readonly baseUrl: string;
  readonly model: string;
  readonly timeoutMs?: number;
  readonly fetch?: typeof globalThis.fetch;
  readonly log?: AnswerLog;
}

export function createOllamaExtractor(opts: OllamaExtractorOptions): Extractor {
  const url = `${withoutTrailingSlash(opts.baseUrl)}/api/chat`;
  return {
    id: `ollama:${opts.model}`,
    async extract(slice, signal) {
      const body = {
        model: opts.model,
        messages: buildMessages(slice),
        stream: false,
        format: EXTRACTION_JSON_SCHEMA,
        options: { temperature: 0, num_ctx: OLLAMA_NUM_CTX },
        keep_alive: "5m",
      };
      const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
      const answer = await postJson({ url, headers: {}, body, signal, timeoutMs, fetch: opts.fetch ?? fetch });
      const parsed = ResponseSchema.safeParse(answer);
      if (!parsed.success) throw unexpectedAnswer();
      if (parsed.data.done_reason === "length") throw unusableAnswer("cut_off", opts.log);
      return factsFromAnswer(parsed.data.message.content, opts.log);
    },
  };
}
