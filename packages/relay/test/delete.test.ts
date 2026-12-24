import { access } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { blobPath } from "../src/storage/blob-files.ts";
import { makeHeader, opId, testKey } from "./helpers/signer.ts";
import { createGroup, errorCode, push, query, startTestRelay } from "./helpers/test-relay.ts";

const structure = Buffer.from("made-up structure ciphertext");
const content = Buffer.from("made-up content ciphertext");
const exists = (path: string) => access(path).then(() => true, () => false);

async function setup() {
  const relay = await startTestRelay();
  const group = await createGroup(relay);
  const headers = [3, 4].map((n) => makeHeader({ group: group.id, n, author: group.device, structure, content }));
  await push(relay, group, group.device, headers);
  const url = (part: string, n: number) => `${group.path}/bodies/${opId(n)}/${part}`;
  await relay.send(group.device, "PUT", url("content", 3), content);
  await relay.send(group.device, "PUT", url("structure", 3), structure);
  const del = (ids: string[], key = group.device) => relay.send(key, "POST", `${group.path}/bodies/delete`, { opIds: ids });
  return { relay, group, url, del };
}

describe("deleteBodies", () => {
  it("drops content, keeps structure, and reports each id", async () => {
    const { relay, group, url, del } = await setup();
    const file = blobPath(relay.dataDir, group.id, opId(3), "content");
    expect(await exists(file)).toBe(true);
    const reply = await del([opId(3), opId(4), opId(9)]);
    expect(reply.json()).toEqual({ deleted: [opId(3), opId(4)], alreadyGone: [], unknown: [opId(9)] });
    expect(await exists(file)).toBe(false);
    for (const n of [3, 4]) {
      const got = await relay.send(group.device, "GET", url("content", n));
      expect([got.status, errorCode(got)]).toEqual([410, "gone"]);
      const put = await relay.send(group.device, "PUT", url("content", n), content);
      expect([put.status, errorCode(put)]).toEqual([410, "gone"]);
    }
    expect((await relay.send(group.device, "GET", url("structure", 3))).bytes).toEqual(structure);
    expect((await del([opId(3)])).json()).toEqual({ deleted: [], alreadyGone: [opId(3)], unknown: [] });
    expect((await query(relay, group, group.device)).status).toBe(200);
  });

  it("refuses the recovery key with 403 and an untrusted key with 401", async () => {
    const { relay, group, url, del } = await setup();
    const byRecovery = await del([opId(3)], group.recovery);
    expect([byRecovery.status, errorCode(byRecovery)]).toEqual([403, "forbidden"]);
    expect((await del([opId(3)], testKey("deviceB"))).status).toBe(401);
    expect((await relay.send(group.device, "GET", url("content", 3))).status).toBe(200);
  });

  it("has no way to name a structure part", async () => {
    const { relay, group } = await setup();
    const path = `${group.path}/bodies/delete`;
    for (const body of [{ opIds: [] }, { opIds: [opId(3), opId(3)] }, { opIds: [opId(3)], part: "structure" }]) {
      expect((await relay.send(group.device, "POST", path, body)).status).toBe(400);
    }
  });
});
