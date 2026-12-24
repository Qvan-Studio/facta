import { ExtractorError, type ExtractorErrorCode } from "../../core/ports/index.ts";

/*
 * One POST to a model endpoint, shared by both extractors. No retries (the job runner owns them),
 * no redirects (they would resend the transcript to another place) and no error that carries a
 * response body, a header or a cause: any of those could echo the prompt or the key into a log.
 */

export const MAX_RESPONSE_BYTES = 1_048_576;

export interface PostJson {
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: unknown;
  readonly signal: AbortSignal;
  readonly timeoutMs: number;
  readonly fetch: typeof globalThis.fetch;
}

function codeFor(status: number): ExtractorErrorCode {
  if (status === 401 || status === 403) return "auth";
  if (status === 404) return "model_not_found";
  if (status === 429) return "rate_limited";
  return status >= 500 ? "server_error" : "bad_request";
}

/** A 200 whose body is not the API's shape: the endpoint is not what the config says it is. */
export function unexpectedAnswer(status = 200): ExtractorError {
  return new ExtractorError("bad_request", status, "the model endpoint answered in an unexpected shape");
}

async function readBounded(response: Response): Promise<string> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body ?? []) {
    size += chunk.byteLength;
    if (size > MAX_RESPONSE_BYTES) throw unexpectedAnswer(response.status);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function exchange(request: PostJson, signal: AbortSignal): Promise<unknown> {
  const response = await request.fetch(request.url, {
    method: "POST",
    headers: { ...request.headers, "Content-Type": "application/json" },
    body: JSON.stringify(request.body),
    redirect: "manual",
    signal,
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new ExtractorError(codeFor(response.status), response.status, `the model endpoint answered ${response.status}`);
  }
  const text = await readBounded(response);
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw unexpectedAnswer(response.status);
  }
}

/** The parsed JSON of a 2xx answer. The caller's own abort is passed through unchanged. */
export async function postJson(request: PostJson): Promise<unknown> {
  const timeout = AbortSignal.timeout(request.timeoutMs);
  try {
    return await exchange(request, AbortSignal.any([request.signal, timeout]));
  } catch (error) {
    request.signal.throwIfAborted();
    if (error instanceof ExtractorError) throw error;
    if (timeout.aborted) throw new ExtractorError("timeout", null, "the model endpoint did not answer in time");
    throw new ExtractorError("unreachable", null, "the model endpoint could not be reached");
  }
}

export const withoutTrailingSlash = (url: string): string => (url.endsWith("/") ? url.slice(0, -1) : url);
