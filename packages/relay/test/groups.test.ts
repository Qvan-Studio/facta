import { describe, expect, it } from "vitest";
import { makeGenesis, makeHeader, testKey } from "./helpers/signer.ts";
import { createGroup, errorCode, newGroupBody, query, startTestRelay } from "./helpers/test-relay.ts";

const device = testKey("deviceA");
const other = testKey("deviceB");
const recovery = testKey("recovery");
const rogue = testKey("recovery2");
const token = ["test", "create-token"].join("-");

describe("group creation", () => {
  it("answers 201 with the id and serves the two headers back", async () => {
    const relay = await startTestRelay();
    const group = await createGroup(relay);
    const reply = await query(relay, group, group.device);
    expect(reply.json()).toEqual({ headers: group.headers, more: false });
  });

  it("answers 409 to a second create for the same id", async () => {
    const relay = await startTestRelay();
    await createGroup(relay);
    const reply = await relay.send(device, "POST", "/v1/groups", newGroupBody(7, device, recovery));
    expect(reply.status).toBe(409);
    expect(errorCode(reply)).toBe("conflict");
  });

  it("refuses a genesis not signed by the recovery key it names", async () => {
    const relay = await startTestRelay();
    const body = newGroupBody(7, device, recovery);
    const forged = { ...body.genesis, signature: makeGenesis(body.genesis.syncGroupId, rogue).signature };
    const reply = await relay.send(device, "POST", "/v1/groups", { ...body, genesis: forged });
    expect(reply.status).toBe(400);
  });

  it("refuses a request whose signer is not the subject of the recovery-signed device-add", async () => {
    const relay = await startTestRelay();
    const reply = await relay.send(other, "POST", "/v1/groups", newGroupBody(7, device, recovery));
    expect(reply.status).toBe(401);
  });

  const group = newGroupBody(7, device, recovery).genesis.syncGroupId;
  const add = makeHeader({ group, n: 1, author: device, signer: recovery, trustType: "device-add", subject: device.publicKey });
  it.each([
    ["a device-add the recovery key did not sign", [makeHeader({ group, n: 1, author: device, trustType: "device-add", subject: device.publicKey })]],
    ["a header that is not a trust op", [add, makeHeader({ group, n: 2, author: device })]],
    ["a header of another group", [add, makeHeader({ group: "AAAAAAAAAAAAAAAAAAAAAA", n: 2, author: device, trustType: "key-epoch" })]],
    ["a header with a bad signature", [{ ...add, hlc: "000000001-0000" }]],
    ["a header the replay ignores", [add, makeHeader({ group, n: 2, author: other, trustType: "key-epoch" })]],
  ])("answers 400 for %s", async (_name, headers) => {
    const relay = await startTestRelay();
    const reply = await relay.send(device, "POST", "/v1/groups", { genesis: makeGenesis(group, recovery), headers });
    expect(reply.status).toBe(400);
    expect(errorCode(reply)).toBe("invalid-request");
  });

  it("answers 400 to a body that is not JSON or has unknown keys", async () => {
    const relay = await startTestRelay();
    for (const body of [Buffer.from("{"), Buffer.from([0xff, 0xfe]), { ...newGroupBody(7, device, recovery), extra: 1 }]) {
      expect((await relay.send(device, "POST", "/v1/groups", body)).status).toBe(400);
    }
  });

  it("answers 403 once the relay holds max-groups groups", async () => {
    const relay = await startTestRelay({ maxGroups: 1 });
    await createGroup(relay, 7);
    const reply = await relay.send(device, "POST", "/v1/groups", newGroupBody(8, device, recovery));
    expect(reply.status).toBe(403);
    expect(errorCode(reply)).toBe("forbidden");
  });

  it("needs the create token when one is configured, and never logs it", async () => {
    const relay = await startTestRelay({ createToken: token });
    const create = (headers: Record<string, string>) =>
      relay.send(device, "POST", "/v1/groups", newGroupBody(7, device, recovery), headers);
    expect((await create({})).status).toBe(403);
    expect((await create({ "facta-create-token": `${token}x` })).status).toBe(403);
    expect((await create({ "facta-create-token": token })).status).toBe(201);
    expect(relay.logs.join("\n")).not.toContain(token);
  });

  it("answers 429 quota-exceeded and keeps nothing when the headers do not fit", async () => {
    const relay = await startTestRelay({ maxGroupBytes: 100 });
    const reply = await relay.send(device, "POST", "/v1/groups", newGroupBody(7, device, recovery));
    expect(reply.status).toBe(429);
    expect(errorCode(reply)).toBe("quota-exceeded");
    const retry = await relay.send(device, "POST", "/v1/groups", newGroupBody(7, device, recovery));
    expect(retry.status).toBe(429); // not 409: the group row was rolled back
  });
});
