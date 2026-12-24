import { RecoveryLookupResponseSchema } from "@qvan-studio/facta-protocol";
import { describe, expect, it } from "vitest";
import { makeHeader, signRequest, testKey, type TestKey } from "./helpers/signer.ts";
import { createGroup, errorCode, newGroupBody, push, startTestRelay, type TestRelay } from "./helpers/test-relay.ts";

const PATH = "/v1/recovery/lookup";

const lookup = (relay: TestRelay, key: TestKey, body: unknown = {}) => relay.send(key, "POST", PATH, body);

const idsFor = async (relay: TestRelay, key: TestKey): Promise<readonly string[]> => {
  const reply = await lookup(relay, key);
  expect(reply.status, reply.bytes.toString()).toBe(200);
  return RecoveryLookupResponseSchema.parse(reply.json()).syncGroupIds;
};

describe("recovery lookup", () => {
  it("returns every group whose current recovery key signed", async () => {
    const relay = await startTestRelay();
    const group = await createGroup(relay);
    expect(await idsFor(relay, group.recovery)).toEqual([group.id]);
    const second = newGroupBody(8, group.device, group.recovery);
    expect((await relay.send(group.device, "POST", "/v1/groups", second)).status).toBe(201);
    expect([...(await idsFor(relay, group.recovery))].sort()).toEqual([group.id, second.genesis.syncGroupId].sort());
  });

  it("follows a recovery-rotate: the old key gets 401, the new one finds the group", async () => {
    const relay = await startTestRelay();
    const group = await createGroup(relay);
    const next = testKey("deviceB"); // any key pair serves as the new recovery key
    expect((await lookup(relay, next)).status).toBe(401);
    const rotate = makeHeader({ group: group.id, n: 3, author: group.device, trustType: "recovery-rotate", subject: next.publicKey });
    expect((await push(relay, group, group.device, [rotate])).status).toBe(200);
    expect((await lookup(relay, group.recovery)).status).toBe(401);
    expect(await idsFor(relay, next)).toEqual([group.id]);
  });

  it("answers the same 401 to a device key, a stranger and an unsigned request", async () => {
    const relay = await startTestRelay();
    const group = await createGroup(relay);
    const unsigned = await relay.raw({ method: "POST", path: PATH, body: Buffer.from("{}") });
    const replies = [unsigned, await lookup(relay, group.device), await lookup(relay, testKey("deviceB"))];
    for (const reply of replies) {
      expect([reply.status, errorCode(reply)]).toEqual([401, "unauthenticated"]);
      expect(reply.bytes.equals(unsigned.bytes)).toBe(true);
    }
  });

  it("refuses a body that is not an empty object, and a replayed request", async () => {
    const relay = await startTestRelay();
    const group = await createGroup(relay);
    expect((await lookup(relay, group.recovery, { syncGroupId: group.id })).status).toBe(400);
    const body = Buffer.from("{}");
    const headers = signRequest(group.recovery, { method: "POST", path: PATH, body, timestamp: relay.now() });
    expect((await relay.raw({ method: "POST", path: PATH, headers, body })).status).toBe(200);
    expect((await relay.raw({ method: "POST", path: PATH, headers, body })).status).toBe(401);
  });

  it("is rate-limited per signer key", async () => {
    const relay = await startTestRelay({ requestsPerMinute: 2 });
    const group = await createGroup(relay);
    expect((await lookup(relay, group.recovery)).status).toBe(200);
    expect((await lookup(relay, group.recovery)).status).toBe(200);
    const limited = await lookup(relay, group.recovery);
    expect([limited.status, errorCode(limited)]).toEqual([429, "rate-limited"]);
  });
});
