import { authHeaders, bodySha256, requestSigningInput } from "@qvan-studio/facta-protocol";
import { TransportError, type Interruption } from "../../core/ports/index.ts";
import type { Reply } from "./errors.ts";

/* One signed request. The path is signed and sent exactly as given; the answer is size-capped. */

export interface RequestOptions {
  readonly origin: string;
  readonly deviceId: string;
  readonly sign: (message: Uint8Array) => string;
  readonly nowMs: () => number;
  readonly nonce: () => string;
  readonly fetch: typeof fetch;
  readonly timeoutMs: number;
}

export interface RequestInput {
  readonly method: "GET" | "POST" | "PUT";
  readonly path: string;
  readonly body?: Uint8Array;
  /** Sent beside the signed headers, which they cannot replace. */
  readonly headers?: Readonly<Record<string, string>>;
  /** For a request that moves more than the usual timeout allows. */
  readonly timeoutMs?: number;
  /** A larger answer is refused without being buffered. */
  readonly maxBytes: number;
}

function signedHeaders(options: RequestOptions, { method, path, body }: RequestInput): Record<string, string> {
  const fields = {
    method,
    path,
    bodySha256: bodySha256(body ?? new Uint8Array()),
    timestamp: options.nowMs(),
    nonce: options.nonce(),
  };
  const signature = options.sign(requestSigningInput(fields));
  return authHeaders({ ...fields, signer: options.deviceId, signature });
}

async function readCapped(response: Response, maxBytes: number): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body ?? []) {
    size += chunk.length;
    if (size > maxBytes) throw new TransportError("bad-response", "the relay's answer is too large", response.status);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

/** What Node's fetch gives as the cause when a connection that was carrying a body is lost. */
const DROPPED: ReadonlySet<unknown> = new Set(["EPIPE", "ECONNRESET", "UND_ERR_SOCKET"]);

/**
 * Whether the transfer had begun: our limit ran out, the answer had started, or the connection went
 * while we were sending. A relay that refuses or cannot be found is none of these.
 */
function interruptionOf(error: unknown, signal: AbortSignal, answered: boolean, sending: boolean): Interruption | undefined {
  if (signal.aborted) return "timed-out";
  const cause = (error as { readonly cause?: { readonly code?: unknown } }).cause;
  return answered || (sending && DROPPED.has(cause?.code)) ? "cut-off" : undefined;
}

export async function signedRequest(options: RequestOptions, input: RequestInput): Promise<Reply> {
  const headers = { ...input.headers, ...signedHeaders(options, input) };
  const signal = AbortSignal.timeout(input.timeoutMs ?? options.timeoutMs);
  let answered = false;
  try {
    const response = await options.fetch(`${options.origin}${input.path}`, {
      method: input.method,
      headers,
      ...(input.body === undefined ? {} : { body: input.body as Uint8Array<ArrayBuffer> }),
      // A redirect would send a signed request somewhere it was not signed for.
      redirect: "error",
      signal,
    });
    answered = true;
    const bytes = await readCapped(response, input.maxBytes);
    return { status: response.status, headers: response.headers, bytes };
  } catch (error) {
    if (error instanceof TransportError) throw error;
    const interrupted = interruptionOf(error, signal, answered, input.body !== undefined);
    const message = interrupted === undefined ? "the relay could not be reached" : "the transfer did not finish";
    throw new TransportError("offline", message, undefined, undefined, undefined, interrupted);
  }
}
