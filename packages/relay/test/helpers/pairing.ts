/* Made-up pairing messages in the protocol's slot shapes, and requests that carry no signature. */
import { randomBytes } from "node:crypto";
import { b64uEncode, PAIRING_SLOTS, type PairingSlot } from "@qvan-studio/facta-protocol";
import { seal } from "./seal.ts";
import { encodeBody, type Reply, type TestRelay } from "./test-relay.ts";

const random = (bytes: number): string => b64uEncode(randomBytes(bytes));

/** `secret` is what a client would seal before it reaches the mailbox. */
export function slotBody(slot: PairingSlot, secret = "made-up secret", protect = seal): unknown {
  const sealed = () => ({ v: 1, nonce: random(24), ciphertext: b64uEncode(protect(secret)) });
  const abort = { v: 1, reason: "cancelled" };
  const bodies: Record<PairingSlot, () => unknown> = {
    "j-commit": () => ({ v: 1, commitment: random(32) }),
    "a-reveal": () => ({ v: 1, nonce: random(32) }),
    "j-reveal": () => ({ v: 1, kemPublicKey: random(1216) }),
    "a-encap": () => ({ v: 1, cipherText: random(1120) }),
    "j-nonce": () => ({ v: 1, nonce: random(32) }),
    "j-identity": sealed,
    "a-grant": sealed,
    "a-abort": () => abort,
    "j-abort": () => abort,
  };
  return bodies[slot]();
}

export const ALL_SLOTS = PAIRING_SLOTS;

export const open = (relay: TestRelay, headers?: Record<string, string>): Promise<Reply> =>
  relay.raw({ method: "POST", path: "/v1/pairing", body: Buffer.from("{}"), ...(headers && { headers }) });

export async function mailbox(relay: TestRelay, headers?: Record<string, string>): Promise<string> {
  const reply = await open(relay, headers);
  if (reply.status !== 201) throw new Error(`no mailbox: ${reply.status}`);
  return (reply.json() as { mailboxId: string }).mailboxId;
}

export const putSlot = (relay: TestRelay, id: string, slot: string, body: unknown): Promise<Reply> =>
  relay.raw({ method: "PUT", path: `/v1/pairing/${id}/${slot}`, body: encodeBody(body) });

export const getSlot = (relay: TestRelay, id: string, slot: string): Promise<Reply> =>
  relay.raw({ method: "GET", path: `/v1/pairing/${id}/${slot}` });
