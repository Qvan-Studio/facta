import { CreateMailboxResponseSchema } from "@qvan-studio/facta-protocol";
import { describe, expect, it, vi } from "vitest";
import { createPairingLimits, pairingRoutes } from "../src/routes/pairing.ts";
import { createPairingMailboxes } from "../src/services/pairing-mailbox.ts";
import { ALL_SLOTS, getSlot, mailbox, open, putSlot, slotBody } from "./helpers/pairing.ts";
import { errorCode, startTestRelay, type Reply } from "./helpers/test-relay.ts";

const outcome = (reply: Reply) => [reply.status, errorCode(reply)];
const UNKNOWN = "0".repeat(26);
const TTL_MS = 600_000;

describe("the pairing mailbox", () => {
  it("is created without any signature, with a 26-character id and a 10-minute life", async () => {
    const relay = await startTestRelay();
    const reply = await open(relay);
    expect(reply.status).toBe(201);
    const body = CreateMailboxResponseSchema.parse(reply.json());
    expect(body.expiresAtMs).toBe(relay.now() + TTL_MS);
    expect((await open(relay)).json()).not.toEqual(body);
  });

  it("passes every slot through, once", async () => {
    const relay = await startTestRelay();
    const id = await mailbox(relay);
    for (const slot of ALL_SLOTS) {
      expect(outcome(await getSlot(relay, id, slot)), slot).toEqual([404, "not-found"]);
      const body = slotBody(slot);
      expect((await putSlot(relay, id, slot, body)).status, slot).toBe(201);
      const read = await getSlot(relay, id, slot);
      expect([read.status, read.json()], slot).toEqual([200, body]);
      expect(outcome(await putSlot(relay, id, slot, slotBody(slot))), slot).toEqual([409, "slot-taken"]);
      expect((await getSlot(relay, id, slot)).json(), slot).toEqual(body);
    }
  });

  it.each([
    ["not JSON", "made-up"],
    ["another slot's shape", JSON.stringify(slotBody("a-reveal"))],
    ["an extra field", JSON.stringify({ ...(slotBody("j-commit") as object), extra: "data" })],
    ["nothing", ""],
  ])("answers 400 for a body that is %s", async (_name, body) => {
    const relay = await startTestRelay();
    const id = await mailbox(relay);
    expect(outcome(await putSlot(relay, id, "j-commit", Buffer.from(body)))).toEqual([400, "invalid-request"]);
    expect((await getSlot(relay, id, "j-commit")).status).toBe(404);
  });

  it("takes the joiner's nonce in its own slot, once", async () => {
    const relay = await startTestRelay();
    const id = await mailbox(relay);
    const body = slotBody("j-nonce");
    expect((await putSlot(relay, id, "j-nonce", body)).status).toBe(201);
    expect((await getSlot(relay, id, "j-nonce")).json()).toEqual(body);
    expect(outcome(await putSlot(relay, id, "j-nonce", slotBody("j-nonce")))).toEqual([409, "slot-taken"]);
  });

  it("refuses a j-reveal that still carries the nonce, like any bad message", async () => {
    const relay = await startTestRelay();
    const id = await mailbox(relay);
    const { nonce } = slotBody("j-nonce") as { nonce: string };
    const body = { ...(slotBody("j-reveal") as object), nonce };
    expect(outcome(await putSlot(relay, id, "j-reveal", body))).toEqual([400, "invalid-request"]);
    expect((await getSlot(relay, id, "j-reveal")).status).toBe(404);
  });

  // Checked on what the route hands to the mailbox: GET parses the bytes again, so the response alone
  // would hide raw bytes kept in memory.
  it("keeps only the message it validated, not other text sent with it", async () => {
    const boxes = createPairingMailboxes(() => 0);
    const kept: Uint8Array[] = [];
    const spy = { ...boxes, put: (_id: string, _slot: string, message: Uint8Array) => void kept.push(message) };
    const put = pairingRoutes(spy, createPairingLimits(() => 0)).find((route) => route.method === "PUT");
    const nonce = (slotBody("a-reveal") as { nonce: string }).nonce;
    // A duplicate key: JSON.parse keeps the last one, so the first never meets the schema.
    const body = Buffer.from(`{"v":"made-up-smuggled","v":1,"nonce":"${nonce}"}`);
    await put?.handle({ params: { id: UNKNOWN, slot: "a-reveal" }, body });
    expect(kept.map((message) => Buffer.from(message).toString())).toEqual([`{"v":1,"nonce":"${nonce}"}`]);
  });

  it.each(["nope", "__proto__", "constructor", "J-COMMIT"])("answers 404 for the slot name %s", async (slot) => {
    const relay = await startTestRelay();
    const id = await mailbox(relay);
    expect(outcome(await putSlot(relay, id, slot, slotBody("j-commit")))).toEqual([404, "not-found"]);
    expect(outcome(await getSlot(relay, id, slot))).toEqual([404, "not-found"]);
  });

  it("answers 404 for a mailbox that does not exist", async () => {
    const relay = await startTestRelay();
    expect(outcome(await putSlot(relay, UNKNOWN, "j-commit", slotBody("j-commit")))).toEqual([404, "not-found"]);
    expect(outcome(await getSlot(relay, UNKNOWN, "j-commit"))).toEqual([404, "not-found"]);
  });

  it("takes no query string", async () => {
    const relay = await startTestRelay();
    const id = await mailbox(relay);
    expect((await getSlot(relay, id, "j-commit?x=1")).status).toBe(400);
  });
});

/** A sealed message whose JSON is `size` bytes long. */
function sealedOfSize(size: number): Buffer {
  const body = JSON.stringify({ ...(slotBody("a-grant") as object), ciphertext: "" });
  return Buffer.from(body.replace('"ciphertext":""', `"ciphertext":"${"A".repeat(size - body.length)}"`));
}

describe("pairing size caps", () => {
  it("answers 413 over 64 KiB in a slot, without keeping it", async () => {
    const relay = await startTestRelay();
    const id = await mailbox(relay);
    expect(outcome(await putSlot(relay, id, "a-grant", sealedOfSize(65_537)))).toEqual([413, "payload-too-large"]);
    expect((await putSlot(relay, id, "a-grant", sealedOfSize(65_536))).status).toBe(201);
  });

  // The slot schemas keep a mailbox well under this over HTTP (only two slots have a free size), so
  // the cap is checked on the service itself.
  it("refuses more than 256 KiB in a mailbox", () => {
    const boxes = createPairingMailboxes(() => 0);
    const { mailboxId } = boxes.create();
    const quarter = new Uint8Array(65_536);
    for (const slot of ["j-commit", "a-reveal", "j-reveal", "a-encap"] as const) boxes.put(mailboxId, slot, quarter);
    expect(() => boxes.put(mailboxId, "j-identity", new Uint8Array(1))).toThrow(expect.objectContaining({ code: "payload-too-large" }));
  });
});

describe("pairing expiry", () => {
  it("answers 410 from the tenth minute on, and reads nothing", async () => {
    const relay = await startTestRelay();
    const id = await mailbox(relay);
    expect((await putSlot(relay, id, "j-commit", slotBody("j-commit"))).status).toBe(201);
    relay.advance(TTL_MS - 1);
    expect((await getSlot(relay, id, "j-commit")).status).toBe(200);
    relay.advance(1);
    expect(outcome(await getSlot(relay, id, "j-commit"))).toEqual([410, "expired"]);
    expect(outcome(await putSlot(relay, id, "a-reveal", slotBody("a-reveal")))).toEqual([410, "expired"]);
  });

  it("still says expired after the sweep, then forgets the mailbox", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      const relay = await startTestRelay();
      const id = await mailbox(relay);
      relay.advance(TTL_MS);
      vi.advanceTimersByTime(30_000);
      expect(outcome(await getSlot(relay, id, "j-commit"))).toEqual([410, "expired"]);
      relay.advance(TTL_MS);
      vi.advanceTimersByTime(30_000);
      expect(outcome(await getSlot(relay, id, "j-commit"))).toEqual([404, "not-found"]);
    } finally {
      vi.useRealTimers();
    }
  });
});

const limited = (reply: Reply) => [...outcome(reply), Number(reply.headers["retry-after"]) > 0];
const RATE_LIMITED = [429, "rate-limited", true];
const from = (ip: string) => ({ "x-forwarded-for": ip });

describe("pairing limits", () => {
  it("allows 10 new mailboxes a minute from one address, whatever the header says", async () => {
    const relay = await startTestRelay();
    for (let i = 0; i < 10; i++) expect((await open(relay, from(`192.0.2.${i}`))).status).toBe(201);
    expect(limited(await open(relay, from("192.0.2.200")))).toEqual(RATE_LIMITED);
    relay.advance(60_000);
    expect((await open(relay)).status).toBe(201);
  });

  it("counts by the last x-forwarded-for entry with --trust-proxy", async () => {
    const relay = await startTestRelay({ trustProxy: true });
    for (let i = 0; i < 10; i++) expect((await open(relay, from(`192.0.2.${i}, 198.51.100.1`))).status).toBe(201);
    expect((await open(relay, from("198.51.100.1"))).status).toBe(429);
    expect((await open(relay, from("198.51.100.2"))).status).toBe(201);
  });

  it("falls back to the socket address for an x-forwarded-for that is no address", async () => {
    const relay = await startTestRelay({ trustProxy: true });
    for (let i = 0; i < 10; i++) expect((await open(relay, from(`made-up-${i}`))).status).toBe(201);
    expect((await open(relay, from("made-up-again"))).status).toBe(429);
  });

  it("allows 300 slot requests a minute from one address", async () => {
    const relay = await startTestRelay();
    const id = await mailbox(relay);
    expect((await putSlot(relay, id, "j-commit", slotBody("j-commit"))).status).toBe(201);
    for (let i = 0; i < 299; i++) expect((await getSlot(relay, id, "j-commit")).status).toBe(200);
    expect(limited(await getSlot(relay, id, "j-commit"))).toEqual(RATE_LIMITED);
    expect(limited(await putSlot(relay, id, "a-reveal", slotBody("a-reveal")))).toEqual(RATE_LIMITED);
    expect((await open(relay)).status).toBe(201); // creation has its own count
  });

  it("holds at most 1,000 open mailboxes", { timeout: 30_000 }, async () => {
    const relay = await startTestRelay({ trustProxy: true });
    for (let ip = 0; ip < 100; ip++) {
      const batch = Array.from({ length: 10 }, () => open(relay, from(`10.0.0.${ip}`)));
      for (const reply of await Promise.all(batch)) expect(reply.status).toBe(201);
    }
    const extra = from("10.0.1.1");
    expect(limited(await open(relay, extra))).toEqual(RATE_LIMITED);
    relay.advance(TTL_MS); // expired mailboxes no longer count
    expect((await open(relay, extra)).status).toBe(201);
  });
});
