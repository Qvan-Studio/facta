/*
 * The pairing mailboxes, in memory only: a restart loses a 10-minute handshake, which is fine.
 * Nothing here is signed, so everything is bounded: a life of 10 minutes, write-once slots, a size
 * per mailbox and a number of open mailboxes. The route validates each message against its slot.
 */
import { randomBytes } from "node:crypto";
import { crockford32Encode, type CreateMailboxResponse, type PairingSlot } from "@qvan-studio/facta-protocol";
import { RelayError } from "../errors.ts";

export const MAILBOX_TTL_MS = 600_000;
export const MAX_OPEN_MAILBOXES = 1_000;
export const MAX_MAILBOX_BYTES = 262_144;

interface Mailbox {
  readonly expiresAtMs: number;
  readonly slots: Map<PairingSlot, Uint8Array>;
  bytes: number;
}

export interface PairingMailboxes {
  create(): CreateMailboxResponse;
  put(id: string, slot: PairingSlot, message: Uint8Array): void;
  get(id: string, slot: PairingSlot): Uint8Array;
  /** Empties expired mailboxes, and forgets those that expired a whole life ago. */
  sweep(): void;
}

const missing = (): RelayError => new RelayError("not-found", "Nothing is there");

export function createPairingMailboxes(now: () => number): PairingMailboxes {
  const boxes = new Map<string, Mailbox>();
  const isOpen = (box: Mailbox): boolean => now() < box.expiresAtMs;
  const live = (id: string): Mailbox => {
    const box = boxes.get(id);
    if (box === undefined) throw missing();
    if (!isOpen(box)) throw new RelayError("expired", "The mailbox has expired");
    return box;
  };
  const assertRoom = (): void => {
    const open = [...boxes.values()].filter(isOpen);
    if (open.length < MAX_OPEN_MAILBOXES) return;
    const first = Math.min(...open.map((box) => box.expiresAtMs));
    const retryAfterSeconds = Math.max(1, Math.ceil((first - now()) / 1000));
    throw new RelayError("rate-limited", "Too many open mailboxes", { retryAfterSeconds });
  };
  return {
    create() {
      assertRoom();
      const mailboxId = crockford32Encode(randomBytes(16));
      const expiresAtMs = now() + MAILBOX_TTL_MS;
      boxes.set(mailboxId, { expiresAtMs, slots: new Map(), bytes: 0 });
      return { mailboxId, expiresAtMs };
    },
    put(id, slot, message) {
      const box = live(id);
      if (box.slots.has(slot)) throw new RelayError("slot-taken", "This slot was already written");
      if (box.bytes + message.length > MAX_MAILBOX_BYTES) {
        throw new RelayError("payload-too-large", "The mailbox is full");
      }
      box.slots.set(slot, message);
      box.bytes += message.length;
    },
    get(id, slot) {
      const message = live(id).slots.get(slot);
      if (message === undefined) throw missing();
      return message;
    },
    sweep() {
      for (const [id, box] of boxes) {
        if (now() >= box.expiresAtMs + MAILBOX_TTL_MS) boxes.delete(id);
        else if (!isOpen(box)) box.slots.clear();
      }
    },
  };
}
