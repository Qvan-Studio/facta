import type { OpHeader } from "@qvan-studio/facta-protocol";
import { loadGolden } from "@qvan-studio/facta-protocol/testing";
import { describe, expect, it } from "vitest";
import { hlcAt, makeGenesis, makeHeader, opId, testKey } from "./helpers/signer.ts";
import { createGroup, errorCode, push, query, startTestRelay, type TestGroup, type TestRelay } from "./helpers/test-relay.ts";

const b = testKey("deviceB");

async function setup() {
  const relay = await startTestRelay();
  const group = await createGroup(relay);
  const op = (n: number, extra: Partial<Parameters<typeof makeHeader>[0]> = {}): OpHeader =>
    makeHeader({ group: group.id, n, author: group.device, ...extra });
  const stored = async (): Promise<string[]> => {
    const page = (await query(relay, group, group.device)).json() as { headers: OpHeader[] };
    return page.headers.map((h) => h.opId);
  };
  return { relay, group, op, stored };
}

const addB = (relay: TestRelay, group: TestGroup) =>
  push(relay, group, group.device, [
    makeHeader({ group: group.id, n: 50, author: group.device, trustType: "device-add", subject: b.publicKey }),
  ]);

describe("header pushes", () => {
  it("accepts new headers and reports an identical re-push as duplicate", async () => {
    const { relay, group, op } = await setup();
    const first = await push(relay, group, group.device, [op(3), op(4)]);
    expect(first.json()).toEqual({ accepted: [opId(3), opId(4)], duplicate: [] });
    const again = await push(relay, group, group.device, [op(3), op(4), op(5)]);
    expect(again.json()).toEqual({ accepted: [opId(5)], duplicate: [opId(3), opId(4)] });
  });

  it("answers 409 conflict to a different header with a known opId, naming it", async () => {
    const { relay, group, op } = await setup();
    await push(relay, group, group.device, [op(3)]);
    const reply = await push(relay, group, group.device, [op(3, { hlc: hlcAt(9_000_000) })]);
    expect(reply.status).toBe(409);
    expect(reply.json()).toMatchObject({ error: { code: "conflict", opId: opId(3) } });
  });

  it.each([
    ["equal to", 0],
    ["older than", -1],
  ])("answers 409 out-of-order to an hlc %s the newest one of that device", async (_name, delta) => {
    const { relay, group, op } = await setup();
    await push(relay, group, group.device, [op(3, { hlc: hlcAt(5_000_000) })]);
    const reply = await push(relay, group, group.device, [op(4, { hlc: hlcAt(5_000_000 + delta) })]);
    expect(reply.status).toBe(409);
    expect(reply.json()).toMatchObject({ error: { code: "out-of-order", opId: opId(4) } });
  });

  it("orders each device by its own hlc only", async () => {
    const { relay, group, op } = await setup();
    await addB(relay, group);
    await push(relay, group, group.device, [op(3, { hlc: hlcAt(5_000_000) })]);
    const reply = await push(relay, group, b, [op(4, { author: b, hlc: hlcAt(10) })]);
    expect(reply.status).toBe(200);
  });

  it("rolls back the whole batch at the first failure", async () => {
    const { relay, group, op, stored } = await setup();
    const reply = await push(relay, group, group.device, [op(3), op(4, { hlc: hlcAt(1) })]);
    expect(reply.status).toBe(409);
    expect(await stored()).toEqual([opId(1), opId(2)]);
  });

  it("answers 400 to a bad signature or a header of another group", async () => {
    const { relay, group, op } = await setup();
    const bad = [
      { ...op(3), hlc: hlcAt(9_000_000) },
      makeHeader({ group: "AAAAAAAAAAAAAAAAAAAAAA", n: 3, author: group.device }),
    ];
    for (const header of bad) {
      const reply = await push(relay, group, group.device, [header]);
      expect(reply.status).toBe(400);
      expect(reply.json()).toMatchObject({ error: { code: "invalid-request", opId: opId(3) } });
    }
  });

  it("answers 403 when the request signer is neither the author nor the signer of the header", async () => {
    const { relay, group, op } = await setup();
    await addB(relay, group);
    const reply = await push(relay, group, b, [op(3)]);
    expect(reply.status).toBe(403);
    expect(errorCode(reply)).toBe("forbidden");
  });

  it("answers 403 to a plain header authored by the recovery key", async () => {
    const { relay, group } = await setup();
    const reply = await push(relay, group, group.recovery, [makeHeader({ group: group.id, n: 3, author: group.recovery })]);
    expect(reply.status).toBe(403);
  });

  it("refuses every invalid golden header with 400", async () => {
    const { relay, group } = await setup();
    for (const vector of loadGolden("invalid-headers") as { name: string; header: unknown }[]) {
      const reply = await relay.send(group.device, "POST", `${group.path}/headers`, { headers: [vector.header] });
      expect(reply.status, vector.name).toBe(400);
    }
  });

  it("stores the golden headers of this group as they are", async () => {
    const relay = await startTestRelay();
    const device = testKey("deviceA");
    const recovery = testKey("recovery");
    const goldens = (loadGolden("headers") as { header: OpHeader }[]).map((vector) => vector.header);
    const id = goldens[0]?.syncGroupId ?? "";
    // Creation ops with their own opIds and old hlcs, so the golden ones come after them.
    const creation = [
      makeHeader({ group: id, n: 101, author: device, signer: recovery, trustType: "device-add", subject: device.publicKey }),
    ];
    const body = { genesis: makeGenesis(id, recovery), headers: creation };
    expect((await relay.send(device, "POST", "/v1/groups", body)).status).toBe(201);
    const plain = goldens[0] as OpHeader;
    const reply = await relay.send(device, "POST", `/v1/groups/${id}/headers`, { headers: [plain] });
    expect(reply.json()).toEqual({ accepted: [plain.opId], duplicate: [] });
  });

  it("ignores frontier entries for unknown devices and honours the known ones", async () => {
    const { relay, group, op } = await setup();
    await push(relay, group, group.device, [op(3)]);
    const since = { [group.device.publicKey]: group.headers[1]?.hlc ?? "", [b.publicKey]: hlcAt(9_999_999) };
    const page = (await query(relay, group, group.device, since)).json() as { headers: OpHeader[] };
    expect(page.headers.map((h) => h.opId)).toEqual([opId(3)]);
  });

  it("answers 400 to a malformed query body", async () => {
    const { relay, group } = await setup();
    for (const body of [{}, { since: { x: "y" } }, { since: {}, limit: 0 }, { since: {}, limit: 5001 }]) {
      expect((await relay.send(group.device, "POST", `${group.path}/headers/query`, body)).status).toBe(400);
    }
  });
});
