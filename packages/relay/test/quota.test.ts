import { canonicalize } from "@qvan-studio/facta-protocol";
import { describe, expect, it } from "vitest";
import { makeHeader, opId, testKey } from "./helpers/signer.ts";
import { createGroup, errorCode, newGroupBody, push, query, startTestRelay } from "./helpers/test-relay.ts";

const content = Buffer.alloc(600, 1);

describe("request rate", () => {
  it("answers 429 rate-limited with whole seconds until the window ends", async () => {
    const relay = await startTestRelay({ requestsPerMinute: 2 });
    const group = await createGroup(relay); // counts against the signer's key, not the group
    const ask = () => query(relay, group, group.device);
    expect((await ask()).status).toBe(200);
    relay.advance(20_500);
    expect((await ask()).status).toBe(200);
    const limited = await ask();
    expect([limited.status, errorCode(limited)]).toEqual([429, "rate-limited"]);
    expect(limited.headers["retry-after"]).toBe("40");
    relay.advance(39_500);
    expect((await ask()).status).toBe(200);
  });

  it("limits group creation per signer key", async () => {
    const relay = await startTestRelay({ requestsPerMinute: 1 });
    const device = testKey("deviceA");
    const create = (fill: number) =>
      relay.send(device, "POST", "/v1/groups", newGroupBody(fill, device, testKey("recovery")));
    expect((await create(7)).status).toBe(201);
    expect((await create(8)).status).toBe(429);
  });

  it("does not spend a group's budget on requests that fail authentication", async () => {
    const relay = await startTestRelay({ requestsPerMinute: 1 });
    const group = await createGroup(relay);
    for (let i = 0; i < 3; i++) expect((await query(relay, group, testKey("deviceB"))).status).toBe(401);
    expect((await query(relay, group, group.device)).status).toBe(200);
  });
});

describe("storage quota", () => {
  async function full() {
    const base = newGroupBody(7, testKey("deviceA"), testKey("recovery"));
    const used = base.headers.reduce((sum, h) => sum + canonicalize(h).length, 0);
    // Room for the group, one more header and one body, and nothing after that.
    const relay = await startTestRelay({ maxGroupBytes: used + 700 + content.length });
    const group = await createGroup(relay);
    const header = makeHeader({ group: group.id, n: 3, author: group.device, content });
    expect((await push(relay, group, group.device, [header])).status).toBe(200);
    const url = `${group.path}/bodies/${opId(3)}/content`;
    expect((await relay.send(group.device, "PUT", url, content)).status).toBe(200);
    return { relay, group, header, url };
  }

  it("refuses writes with retry-after 3600 while reads and deletes still work", async () => {
    const { relay, group, header, url } = await full();
    const more = makeHeader({ group: group.id, n: 4, author: group.device });
    const spare = makeHeader({ group: group.id, n: 5, author: group.device });
    const reply = await push(relay, group, group.device, [more, spare]);
    expect([reply.status, errorCode(reply)]).toEqual([429, "quota-exceeded"]);
    expect(reply.headers["retry-after"]).toBe("3600");
    expect((await push(relay, group, group.device, [header])).status).toBe(200); // a duplicate adds nothing
    expect((await relay.send(group.device, "GET", url)).status).toBe(200);
    expect((await query(relay, group, group.device)).status).toBe(200);
    const del = await relay.send(group.device, "POST", `${group.path}/bodies/delete`, { opIds: [opId(3)] });
    expect(del.status).toBe(200);
    expect((await push(relay, group, group.device, [more])).status).toBe(200); // the space came back
  });

  it("counts body bytes", async () => {
    const relay = await startTestRelay({ maxGroupBytes: 1500 });
    const group = await createGroup(relay);
    const header = makeHeader({ group: group.id, n: 3, author: group.device, content });
    const pushedReply = await push(relay, group, group.device, [header]);
    expect(pushedReply.status).toBe(200);
    const reply = await relay.send(group.device, "PUT", `${group.path}/bodies/${opId(3)}/content`, content);
    expect([reply.status, errorCode(reply)]).toEqual([429, "quota-exceeded"]);
  });
});
