/*
 * The unsigned pairing mailbox. Every request is limited by client address before its body is read,
 * and only a message of the slot's own schema is kept.
 */
import {
  PAIRING_SLOTS,
  PairingAbortSchema,
  PairingCommitSchema,
  PairingEncapSchema,
  PairingNonceSchema,
  PairingRevealSchema,
  PairingSealedSchema,
  type PairingSlot,
} from "@qvan-studio/facta-protocol";
import { z } from "zod";
import { RelayError } from "../errors.ts";
import { createRateLimiter, type RateLimiter } from "../http/rate-limit.ts";
import type { OpenRoute } from "../http/router.ts";
import type { PairingMailboxes } from "../services/pairing-mailbox.ts";
import { MAX_JSON_BYTES } from "./limits.ts";
import { parseJson } from "./parse.ts";

const CREATES_PER_MINUTE_PER_IP = 10;
/** Both sides poll once a second, often from one address: 120 a minute, plus room to write. */
const SLOT_REQUESTS_PER_MINUTE_PER_IP = 300;

const SLOT_SCHEMAS = {
  "j-commit": PairingCommitSchema,
  "a-reveal": PairingNonceSchema,
  "j-reveal": PairingRevealSchema,
  "a-encap": PairingEncapSchema,
  "j-nonce": PairingNonceSchema,
  "j-identity": PairingSealedSchema,
  "a-grant": PairingSealedSchema,
  "a-abort": PairingAbortSchema,
  "j-abort": PairingAbortSchema,
} as const satisfies Record<PairingSlot, z.ZodType>;

const EmptyRequestSchema = z.strictObject({});

export interface PairingLimits {
  readonly creates: RateLimiter;
  readonly slots: RateLimiter;
}

export const createPairingLimits = (now: () => number): PairingLimits => ({
  creates: createRateLimiter(CREATES_PER_MINUTE_PER_IP, now),
  slots: createRateLimiter(SLOT_REQUESTS_PER_MINUTE_PER_IP, now),
});

const limitBy = (limiter: RateLimiter) => (client: string): void => {
  const retryAfterSeconds = limiter.take(client);
  if (retryAfterSeconds !== undefined) throw new RelayError("rate-limited", "Too many requests", { retryAfterSeconds });
};

function slotNamed(name: string | undefined): PairingSlot {
  const slot = PAIRING_SLOTS.find((each) => each === name);
  if (slot === undefined) throw new RelayError("not-found", "No such slot");
  return slot;
}

export function pairingRoutes(mailboxes: PairingMailboxes, limits: PairingLimits): OpenRoute[] {
  const pattern = "/v1/pairing/:id/:slot";
  return [
    {
      method: "POST",
      pattern: "/v1/pairing",
      maxBody: MAX_JSON_BYTES,
      gate: limitBy(limits.creates),
      async handle({ body }) {
        parseJson(EmptyRequestSchema, body);
        return { status: 201, json: mailboxes.create() };
      },
    },
    {
      method: "PUT",
      pattern,
      maxBody: MAX_JSON_BYTES, // the per-slot cap
      gate: limitBy(limits.slots),
      async handle({ params, body }) {
        const slot = slotNamed(params.slot);
        // Re-serialised: what the schema did not see (a duplicate key, say) is not kept.
        const message = Buffer.from(JSON.stringify(parseJson(SLOT_SCHEMAS[slot], body)));
        mailboxes.put(params.id ?? "", slot, message);
        return { status: 201, json: {} };
      },
    },
    {
      method: "GET",
      pattern,
      maxBody: 0,
      gate: limitBy(limits.slots),
      async handle({ params }) {
        const message = mailboxes.get(params.id ?? "", slotNamed(params.slot));
        return { status: 200, json: JSON.parse(Buffer.from(message).toString("utf8")) as unknown };
      },
    },
  ];
}
