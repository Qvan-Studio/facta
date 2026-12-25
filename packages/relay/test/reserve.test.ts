/*
 * The reserve above the byte quota and the trust header limit, over HTTP: what a full group still
 * accepts so it can revoke a device or be recovered, and that nothing else gets in.
 */
import { canonicalize, type OpHeader } from "@qvan-studio/facta-protocol";
import { describe, expect, it } from "vitest";
import { QUOTA_RESERVE_BYTES } from "../src/services/quota.ts";
import { MAX_TRUST_HEADERS_PER_GROUP } from "../src/services/trust-service.ts";
import { openRelayDatabase } from "../src/storage/schema.ts";
import { fill } from "./helpers/service.ts";
import { groupId, makeHeader, opId, testKey, type HeaderSpec, type TestKey } from "./helpers/signer.ts";
import { createGroup, errorCode, newGroupBody, push, query, startTestRelay, type Reply } from "./helpers/test-relay.ts";

const a = testKey("deviceA");
const b = testKey("deviceB");
const c = testKey("deviceC");
const recovery = testKey("recovery");
const GROUP = groupId(7);

type Trust = Pick<HeaderSpec, "trustType" | "subject" | "signer" | "content">;
const header = (n: number, author: TestKey, spec: Trust = {}): OpHeader => makeHeader({ group: GROUP, n, author, ...spec });
const epoch = (n: number) => header(n, a, { trustType: "key-epoch" });
const remove = (n: number, subject: TestKey) => header(n, a, { trustType: "device-remove", subject: subject.publicKey });
const rotate = (n: number, signer: TestKey) =>
  header(n, a, { trustType: "recovery-rotate", signer, subject: testKey("recovery2").publicKey });
const addC = (n: number, signer: TestKey, author = c) =>
  header(n, author, { trustType: "device-add", signer, subject: c.publicKey });

/** The bytes `makeHeader` puts into each part's hash by default. */
const structureOf = (n: number) => new Uint8Array([n, 1]);
const content = Buffer.alloc(2_000, 1); // more than the add and the epoch below take

const addB = header(3, a, { trustType: "device-add", subject: b.publicKey });
const bigOp = header(4, b, { content }); // its content fills the group; its structure is not uploaded

/** `deviceA` and `deviceB` trusted, and not one byte of quota left. */
async function fullGroup() {
  const stored = [...newGroupBody(7, a, recovery).headers, addB, bigOp];
  const used = stored.reduce((sum, h) => sum + canonicalize(h).length, content.length);
  const relay = await startTestRelay({ maxGroupBytes: used });
  const group = await createGroup(relay);
  expect((await push(relay, group, a, [addB])).status).toBe(200);
  expect((await push(relay, group, b, [bigOp])).status).toBe(200);
  expect((await relay.send(b, "PUT", `${group.path}/bodies/${opId(4)}/content`, content)).status).toBe(200);
  const send = (key: TestKey, ...headers: OpHeader[]) => push(relay, group, key, headers);
  const put = (key: TestKey, n: number, part = "structure", bytes: Uint8Array = structureOf(n)) =>
    relay.send(key, "PUT", `${group.path}/bodies/${opId(n)}/${part}`, bytes);
  const remove4 = (key: TestKey) => relay.send(key, "POST", `${group.path}/bodies/delete`, { opIds: [opId(4)] });
  return { relay, group, send, put, deleteBig: remove4 };
}

function expectStatus(reply: Reply, status: number): void {
  expect(reply.status, reply.bytes.toString()).toBe(status);
  if (status === 429) expect(errorCode(reply)).toBe("quota-exceeded");
}

describe("a full group can still revoke", () => {
  it("accepts [device-remove, key-epoch] and then the structure bodies of both", async () => {
    const { relay, group, send, put } = await fullGroup();
    expectStatus(await send(a, remove(10, b), epoch(11)), 200);
    expectStatus(await query(relay, group, b), 401);
    expectStatus(await put(a, 10), 200);
    expectStatus(await put(a, 11), 200); // the wrapped epoch keys, which the others need
    expectStatus(await put(a, 10, "content", new Uint8Array([10, 2])), 429); // no content is covered
    expectStatus(await put(a, 11, "content", new Uint8Array([11, 2])), 429);
  });

  it("accepts a device-remove pushed alone, and its structure body", async () => {
    const { send, put } = await fullGroup();
    expectStatus(await send(a, remove(10, b)), 200);
    expectStatus(await put(a, 10), 200);
  });

  it("accepts a recovery-signed recovery-rotate, a key-epoch after it and its structure body", async () => {
    const { send, put } = await fullGroup();
    expectStatus(await send(a, rotate(10, recovery), epoch(11)), 200);
    expectStatus(await put(a, 10), 200);
    expectStatus(await put(a, 11), 200);
  });
});

describe("a full group can still be recovered", () => {
  it("accepts a recovery-signed device-add, its structure body and then deletes by the new device", async () => {
    const { send, put, deleteBig } = await fullGroup();
    const epochByC = header(11, c, { trustType: "key-epoch" });
    expectStatus(await send(recovery, addC(10, recovery)), 200);
    expectStatus(await put(recovery, 10), 200);
    expectStatus(await send(c, epochByC), 429); // a later batch gets no reserve
    expectStatus(await deleteBig(c), 200);
    expectStatus(await send(c, epochByC), 200); // the space came back
  });

  it("accepts a key-epoch after a recovery-signed device-add in one batch", async () => {
    const { send } = await fullGroup();
    expectStatus(await send(a, addC(10, recovery, a), epoch(11)), 200);
  });
});

describe("nothing else uses the reserve", () => {
  it("keeps the key-epoch's body inside the same 64 KiB", async () => {
    const big = new Uint8Array(QUOTA_RESERVE_BYTES).fill(1);
    const wide = makeHeader({ group: GROUP, n: 11, author: a, trustType: "key-epoch", structure: big });
    const { send, put } = await fullGroup();
    expectStatus(await send(a, remove(10, b), wide), 200);
    expectStatus(await put(a, 11, "structure", big), 429); // the two headers already took part of it
  });

  it.each([
    ["a device-remove of a key that was never trusted", [remove(10, c)]],
    ["a device-remove of such a key and a key-epoch", [remove(10, c), epoch(11)]],
    ["a recovery-rotate signed by a trusted device", [rotate(10, a)]],
    ["a device-add signed by a trusted device", [addC(10, a, a)]],
    ["a key-epoch alone", [epoch(10)]],
    ["a key-epoch before the removal", [epoch(10), remove(11, b)]],
    ["an ordinary op", [header(10, a)]],
    ["an ordinary op after a removal", [remove(10, b), header(11, a)]],
  ])("refuses %s", async (_name, headers) => {
    const { send } = await fullGroup();
    expectStatus(await send(a, ...headers), 429);
  });

  it("refuses a second removal of a device, and a key-epoch after a re-sent one", async () => {
    const { send } = await fullGroup();
    expectStatus(await send(a, remove(10, b)), 200);
    expectStatus(await send(a, remove(11, b)), 429);
    expectStatus(await send(a, remove(10, b), epoch(12)), 429);
  });

  it("refuses the structure body of an op that did not qualify", async () => {
    const { put } = await fullGroup();
    expectStatus(await put(a, 1), 429); // the creating device-add
    expectStatus(await put(a, 2), 429); // the group's first key-epoch
    expectStatus(await put(b, 3), 429); // a device-add signed by a device
    expectStatus(await put(b, 4), 429); // an ordinary op
  });
});

describe("the reserve above the trust header limit", () => {
  it("covers a revocation and a recovery on a group at the limit", async () => {
    const relay = await startTestRelay();
    const group = await createGroup(relay);
    expectStatus(await push(relay, group, a, [addB]), 200);
    const db = openRelayDatabase(relay.dataDir, relay.now);
    fill({ db }, MAX_TRUST_HEADERS_PER_GROUP - 3);
    db.close();
    expectStatus(await push(relay, group, a, [epoch(9_000)]), 429);
    expectStatus(await push(relay, group, a, [remove(9_001, c)]), 429);
    expectStatus(await push(relay, group, a, [remove(9_002, b), epoch(9_003)]), 200);
    expectStatus(await push(relay, group, recovery, [addC(9_004, recovery)]), 200);
    const url = `${group.path}/bodies/${opId(9_002)}/structure`;
    expectStatus(await relay.send(a, "PUT", url, new Uint8Array([9_002 & 255, 1])), 200);
  });
});
