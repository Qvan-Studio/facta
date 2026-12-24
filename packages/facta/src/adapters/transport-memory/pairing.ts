import { randomBytes } from "node:crypto";
import { crockford32Encode } from "@qvan-studio/facta-protocol";
import { MAX_SLOT_BYTES, TransportError, type PairingMailbox, type PairingSlot } from "../../core/ports/index.ts";

/*
 * The relay's mailbox rules in memory, for tests: each slot written once, a life of 10 minutes, a
 * size per slot and per mailbox. Messages are stored as given: the real relay checks their shape.
 */

const TTL_MS = 600_000;
const MAX_MAILBOX_BYTES = 262_144;

interface Mailbox {
  readonly expiresAtMs: number;
  readonly slots: Map<PairingSlot, string>;
}

export function createMemoryPairing(now: () => number): PairingMailbox {
  const boxes = new Map<string, Mailbox>();
  const open = (mailboxId: string): Mailbox | null => {
    const box = boxes.get(mailboxId);
    return box === undefined || now() >= box.expiresAtMs ? null : box;
  };
  return {
    async createMailbox() {
      const mailboxId = crockford32Encode(randomBytes(16));
      const expiresAtMs = now() + TTL_MS;
      boxes.set(mailboxId, { expiresAtMs, slots: new Map() });
      return { mailboxId, expiresAtMs };
    },
    async putSlot(mailboxId, slot, body) {
      const box = open(mailboxId);
      if (box === null) return "expired";
      if (box.slots.has(slot)) return "taken";
      const message = JSON.stringify(body);
      const held = [...box.slots.values()].reduce((sum, each) => sum + each.length, 0);
      if (message.length > MAX_SLOT_BYTES || held + message.length > MAX_MAILBOX_BYTES) {
        throw new TransportError("payload-too-large", "the memory relay refused: payload-too-large");
      }
      box.slots.set(slot, message);
      return "ok";
    },
    async getSlot(mailboxId, slot) {
      if (!boxes.has(mailboxId)) return null;
      const box = open(mailboxId);
      if (box === null) return "expired";
      const message = box.slots.get(slot);
      return message === undefined ? null : (JSON.parse(message) as never);
    },
  };
}
