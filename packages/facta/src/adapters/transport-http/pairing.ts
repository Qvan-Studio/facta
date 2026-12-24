import {
  CreateMailboxResponseSchema,
  PairingAbortSchema,
  PairingCommitSchema,
  PairingEncapSchema,
  PairingNonceSchema,
  PairingRevealSchema,
  PairingSealedSchema,
} from "@qvan-studio/facta-protocol";
import { TransportError, type PairingMailbox, type PairingSlot } from "../../core/ports/index.ts";
import { relayError, type Reply } from "./errors.ts";

/*
 * The relay's pairing mailbox: the one unsigned data endpoint, so nothing here carries a key or a
 * signature. Every answer is untrusted and parsed with the protocol's schema for its slot.
 */

export interface HttpPairingOptions {
  readonly origin: string;
  readonly fetch: typeof fetch;
  readonly timeoutMs: number;
  readonly nowMs: () => number;
}

const MAX_REPLY_BYTES = 128 * 1024; // a slot is at most 64 KiB

const SCHEMAS = {
  "j-commit": PairingCommitSchema,
  "a-reveal": PairingNonceSchema,
  "j-reveal": PairingRevealSchema,
  "a-encap": PairingEncapSchema,
  "j-nonce": PairingNonceSchema,
  "j-identity": PairingSealedSchema,
  "a-grant": PairingSealedSchema,
  "a-abort": PairingAbortSchema,
  "j-abort": PairingAbortSchema,
} as const;

async function request(options: HttpPairingOptions, method: "GET" | "POST" | "PUT", path: string, body?: unknown) {
  try {
    const response = await options.fetch(`${options.origin}${path}`, {
      method,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      redirect: "error",
      signal: AbortSignal.timeout(options.timeoutMs),
    });
    const chunks: Uint8Array[] = [];
    let size = 0;
    for await (const chunk of response.body ?? []) {
      size += chunk.length;
      if (size > MAX_REPLY_BYTES) throw new TransportError("bad-response", "the relay's answer is too large");
      chunks.push(chunk);
    }
    return { status: response.status, headers: response.headers, bytes: Buffer.concat(chunks, size) };
  } catch (error) {
    if (error instanceof TransportError) throw error;
    throw new TransportError("offline", "the relay could not be reached");
  }
}

/** Undefined when the bytes are not JSON. */
function json({ bytes }: Reply): unknown {
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as unknown;
  } catch {
    return undefined;
  }
}

const slotPath = (mailboxId: string, slot: PairingSlot): string =>
  `/v1/pairing/${encodeURIComponent(mailboxId)}/${slot}`;

export function createHttpPairing(options: HttpPairingOptions): PairingMailbox {
  const fail = (reply: Reply): TransportError => relayError(reply, options.nowMs());
  return {
    async createMailbox() {
      const reply = await request(options, "POST", "/v1/pairing", {});
      if (reply.status !== 201) throw fail(reply);
      const parsed = CreateMailboxResponseSchema.safeParse(json(reply));
      if (!parsed.success) throw new TransportError("bad-response", "the relay's answer does not match the protocol");
      return parsed.data;
    },
    async putSlot(mailboxId, slot, body) {
      const reply = await request(options, "PUT", slotPath(mailboxId, slot), body);
      if (reply.status === 201) return "ok";
      if (reply.status === 409) return "taken";
      // The relay forgets a mailbox some time after it expired: both look the same to a writer.
      if (reply.status === 410 || reply.status === 404) return "expired";
      throw fail(reply);
    },
    async getSlot(mailboxId, slot) {
      const reply = await request(options, "GET", slotPath(mailboxId, slot));
      if (reply.status === 404) return null;
      if (reply.status === 410) return "expired";
      if (reply.status !== 200) throw fail(reply);
      const parsed = SCHEMAS[slot].safeParse(json(reply));
      // The schema was picked by `slot`, so the data is that slot's message.
      return parsed.success ? (parsed.data as never) : "invalid";
    },
  };
}
