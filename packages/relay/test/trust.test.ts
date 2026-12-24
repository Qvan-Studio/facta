import { headerSigningInput, type OpHeader, type TrustType, compareOrderKey } from "@qvan-studio/facta-protocol";
import { goldenSeed, loadGolden, type GoldenKeyName } from "@qvan-studio/facta-protocol/testing";
import { describe, expect, it } from "vitest";
import { insertGroup, getGroup } from "../src/storage/repos/groups.ts";
import { listTrustedKeys } from "../src/storage/repos/trusted-keys.ts";
import { pushHeaders } from "../src/services/header-service.ts";
import { openRelayDatabase } from "../src/storage/schema.ts";
import { groupId, hlcAt, keyFromSeed, makeGenesis, makeHeader, testKey, type TestKey } from "./helpers/signer.ts";
import { createGroup, errorCode, push, query, startTestRelay, tempDir } from "./helpers/test-relay.ts";

interface TrustCase {
  name: string;
  root: { recoveryKey: string };
  headers: { opId: string; hlc: string; deviceId: string; trustType: TrustType; subjectKey?: string; signerKey: string }[];
  expected: { recoveryKey: string; trusted: string[]; ignored: string[] };
}

const names: GoldenKeyName[] = ["deviceA", "deviceB", "deviceC", "recovery", "recovery2"];
const keys = new Map<string, TestKey>(names.map((n) => keyFromSeed(goldenSeed(n))).map((k) => [k.publicKey, k]));
const group = groupId(7);

/** The golden trust fields as a complete header signed by the key they name. */
function signed(fields: TrustCase["headers"][number]): OpHeader {
  const unsigned = { ...fields, v: 1 as const, syncGroupId: group, structureHash: "A".repeat(43), contentHash: "A".repeat(43) };
  const signer = keys.get(fields.signerKey);
  if (signer === undefined) throw new Error("golden signer without a seed");
  return { ...unsigned, signature: signer.sign(headerSigningInput(unsigned)) };
}

describe("the golden trust sequences through the push service", () => {
  it.each(loadGolden("trust") as TrustCase[])("$name", async (vector) => {
    const db = openRelayDatabase(await tempDir(), () => 0);
    try {
      const genesis = { ...makeGenesis(group, testKey("recovery")), recoverySignKey: vector.root.recoveryKey };
      insertGroup(db, { id: group, genesisJson: JSON.stringify(genesis), recoveryKey: vector.root.recoveryKey, createdAtMs: 0 });
      const rejected: string[] = [];
      for (const header of [...vector.headers].sort(compareOrderKey)) {
        const request = { group, signer: header.signerKey, headers: [signed(header)] };
        try {
          pushHeaders({ db, now: () => 0, maxGroupBytes: 1_000_000 }, request);
        } catch (error) {
          expect((error as { code: string }).code).toBe("forbidden");
          rejected.push(header.opId);
        }
      }
      expect(rejected).toEqual(vector.expected.ignored);
      expect(listTrustedKeys(db, group)).toEqual(vector.expected.trusted);
      expect(getGroup(db, group)?.recoveryKey).toBe(vector.expected.recoveryKey);
    } finally {
      db.close();
    }
  });
});

describe("trust over HTTP", () => {
  const b = testKey("deviceB");

  it("trusts an added device, and answers it 401 once it is removed", async () => {
    const relay = await startTestRelay();
    const g = await createGroup(relay);
    expect((await query(relay, g, b)).status).toBe(401);
    const add = makeHeader({ group: g.id, n: 3, author: g.device, trustType: "device-add", subject: b.publicKey });
    expect((await push(relay, g, g.device, [add])).status).toBe(200);
    expect((await query(relay, g, b)).status).toBe(200);
    const remove = makeHeader({ group: g.id, n: 4, author: g.device, trustType: "device-remove", subject: b.publicKey });
    expect((await push(relay, g, g.device, [remove])).status).toBe(200);
    expect((await query(relay, g, b)).status).toBe(401);
  });

  it("stops the old recovery key from signing requests after a recovery-rotate", async () => {
    const relay = await startTestRelay();
    const g = await createGroup(relay);
    const next = testKey("recovery2");
    expect((await query(relay, g, g.recovery)).status).toBe(200);
    const rotate = makeHeader({ group: g.id, n: 3, author: g.device, trustType: "recovery-rotate", subject: next.publicKey });
    expect((await push(relay, g, g.device, [rotate])).status).toBe(200);
    expect((await query(relay, g, g.recovery)).status).toBe(401);
    expect((await query(relay, g, next)).status).toBe(200);
  });

  it("replays from the genesis key after a rotation, so earlier headers stay authorized", async () => {
    const relay = await startTestRelay();
    const g = await createGroup(relay);
    const next = testKey("recovery2");
    const rotate = makeHeader({ group: g.id, n: 3, author: g.device, trustType: "recovery-rotate", subject: next.publicKey });
    const add = makeHeader({ group: g.id, n: 4, author: g.device, trustType: "device-add", subject: b.publicKey });
    expect((await push(relay, g, g.device, [rotate, add])).status).toBe(200);
    expect((await query(relay, g, g.device)).status).toBe(200);
    expect((await query(relay, g, b)).status).toBe(200);
  });

  it("accepts a recovered device's device-add pushed by the recovery key", async () => {
    const relay = await startTestRelay();
    const g = await createGroup(relay);
    const add = makeHeader({ group: g.id, n: 3, author: b, signer: g.recovery, trustType: "device-add", subject: b.publicKey });
    expect((await push(relay, g, g.recovery, [add])).status).toBe(200);
    expect((await query(relay, g, b)).status).toBe(200);
  });

  it("answers 403 to a trust header the replay ignores, and keeps the list", async () => {
    const relay = await startTestRelay();
    const g = await createGroup(relay);
    const add = makeHeader({ group: g.id, n: 3, author: g.device, trustType: "device-add", subject: b.publicKey });
    expect((await push(relay, g, g.device, [add])).status).toBe(200);
    // b is trusted now, but this op is ordered before the one that added it.
    const c = testKey("deviceC");
    const early = makeHeader({ group: g.id, n: 4, author: b, hlc: hlcAt(1), trustType: "device-add", subject: c.publicKey });
    const reply = await push(relay, g, b, [early]);
    expect([reply.status, errorCode(reply)]).toEqual([403, "forbidden"]);
    expect((await query(relay, g, c)).status).toBe(401);
  });
});

describe("headers written under another device's id", () => {
  const b = testKey("deviceB");
  const far = hlcAt(2 ** 45);

  /** A group trusting the device from `createGroup` (A) and b. */
  async function twoDevices() {
    const relay = await startTestRelay();
    const g = await createGroup(relay);
    const add = makeHeader({ group: g.id, n: 3, author: g.device, trustType: "device-add", subject: b.publicKey });
    expect((await push(relay, g, g.device, [add])).status).toBe(200);
    return { relay, g };
  }

  it.each([
    ["a key-epoch", "key-epoch", false],
    ["a device-add of the other device", "device-add", true],
    ["a device-remove", "device-remove", true],
  ] as const)("refuses %s signed by a trusted device, so the author is not blocked", async (_name, trustType, hasSubject) => {
    const { relay, g } = await twoDevices();
    const subject = hasSubject ? { subject: g.device.publicKey } : {};
    const forged = makeHeader({ group: g.id, n: 4, author: g.device, signer: b, hlc: far, trustType, ...subject });
    const reply = await push(relay, g, b, [forged]);
    expect([reply.status, errorCode(reply)]).toEqual([403, "forbidden"]);
    const remove = makeHeader({ group: g.id, n: 5, author: g.device, trustType: "device-remove", subject: b.publicKey });
    expect((await push(relay, g, g.device, [remove])).status).toBe(200);
  });

  it("refuses a device-add introducing an author that is already trusted but has pushed nothing", async () => {
    const { relay, g } = await twoDevices();
    const c = testKey("deviceC");
    const add = makeHeader({ group: g.id, n: 4, author: g.device, trustType: "device-add", subject: c.publicKey });
    expect((await push(relay, g, g.device, [add])).status).toBe(200);
    const forged = makeHeader({ group: g.id, n: 5, author: c, signer: b, hlc: far, trustType: "device-add", subject: c.publicKey });
    expect((await push(relay, g, b, [forged])).status).toBe(403);
  });

  it("accepts an old device's device-add for its replacement (device reset)", async () => {
    const { relay, g } = await twoDevices();
    const next = testKey("deviceC");
    const add = makeHeader({ group: g.id, n: 4, author: next, signer: g.device, trustType: "device-add", subject: next.publicKey });
    expect((await push(relay, g, g.device, [add])).status).toBe(200);
    expect((await push(relay, g, g.device, [add])).json()).toEqual({ accepted: [], duplicate: [add.opId] });
    expect((await query(relay, g, next)).status).toBe(200);
  });
});
