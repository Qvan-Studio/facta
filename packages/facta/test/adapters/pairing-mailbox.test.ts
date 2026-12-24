import { describe, expect, it } from "vitest";
import { createMemoryRelay } from "../../src/adapters/transport-memory/index.ts";
import type { PairingMailbox, Transport } from "../../src/core/ports/index.ts";
import { httpTransport, useRelays } from "../support/relay.ts";

/* The pairing mailbox of both transports: the in-memory one and the real relay over HTTP. */

const COMMIT = { v: 1 as const, commitment: "A".repeat(43) };
const UNKNOWN = "0".repeat(26);
const TTL_MS = 600_000;

interface Box {
  readonly mailbox: PairingMailbox;
  /** Moves the relay's clock. */
  advance(ms: number): void;
}

function behaves(make: () => Promise<Box>): void {
  it("keeps one message per slot, written once", async () => {
    const { mailbox } = await make();
    const { mailboxId } = await mailbox.createMailbox();
    expect(mailboxId).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
    expect(await mailbox.getSlot(mailboxId, "j-commit")).toBeNull();
    expect(await mailbox.putSlot(mailboxId, "j-commit", COMMIT)).toBe("ok");
    expect(await mailbox.putSlot(mailboxId, "j-commit", COMMIT)).toBe("taken");
    expect(await mailbox.getSlot(mailboxId, "j-commit")).toEqual(COMMIT);
  });

  it("says expired for a mailbox past its life, and refuses a write to an unknown one", async () => {
    const { mailbox, advance } = await make();
    const { mailboxId } = await mailbox.createMailbox();
    await mailbox.putSlot(mailboxId, "j-commit", COMMIT);
    advance(TTL_MS);
    expect(await mailbox.getSlot(mailboxId, "j-commit")).toBe("expired");
    expect(await mailbox.putSlot(mailboxId, "a-abort", { v: 1, reason: "cancelled" })).toBe("expired");
    expect(await mailbox.putSlot(UNKNOWN, "j-commit", COMMIT)).toBe("expired");
  });
}

describe("the memory pairing mailbox", () => {
  behaves(async () => {
    let now = 1_000;
    const relay = createMemoryRelay({ now: () => now });
    const transport = relay.transportFor({ deviceId: "d", syncGroupId: "g" });
    return { mailbox: transport.pairing, advance: (ms) => void (now += ms) };
  });

  it("refuses a message over the slot's size cap", async () => {
    const mailbox = createMemoryRelay().transportFor({ deviceId: "d", syncGroupId: "g" }).pairing;
    const { mailboxId } = await mailbox.createMailbox();
    const huge = { v: 1 as const, nonce: "A".repeat(32), ciphertext: "A".repeat(65_536) };
    await expect(mailbox.putSlot(mailboxId, "a-grant", huge)).rejects.toMatchObject({ kind: "payload-too-large" });
  });
});

describe("the HTTP pairing mailbox against the real relay", () => {
  const relays = useRelays();
  const transportAt = (url: string): Transport =>
    httpTransport({ baseUrl: url, syncGroupId: "BwcHBwcHBwcHBwcHBwcHBw", deviceId: "d", sign: () => "unused" });

  behaves(async () => {
    let skew = 0;
    const { url } = await relays(() => Date.now() + skew);
    return { mailbox: transportAt(url).pairing, advance: (ms) => void (skew += ms) };
  });

  it("answers invalid for a slot that is not this protocol's message", async () => {
    const reply = () => Promise.resolve(new Response('{"v":2}', { status: 200 }));
    const { createHttpPairing } = await import("../../src/adapters/transport-http/pairing.ts");
    const mailbox = createHttpPairing({ origin: "http://127.0.0.1:1", fetch: reply, timeoutMs: 1_000, nowMs: Date.now });
    expect(await mailbox.getSlot(UNKNOWN, "j-commit")).toBe("invalid");
  });

  it("reports an unreachable relay as offline", async () => {
    await expect(transportAt("http://127.0.0.1:1").pairing.createMailbox()).rejects.toMatchObject({ kind: "offline" });
  });
});
