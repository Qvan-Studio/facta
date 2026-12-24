/* What a batch of trust headers costs, and how many a group may hold. */
import { canonicalize } from "@qvan-studio/facta-protocol";
import { describe, expect, it } from "vitest";
import { QUOTA_RESERVE_BYTES } from "../src/services/quota.ts";
import { MAX_TRUST_HEADERS_PER_GROUP, TRUST_HEADER_RESERVE } from "../src/services/trust-service.ts";
import type { SqliteDriver } from "../src/storage/driver.ts";
import { insertHeader } from "../src/storage/repos/headers.ts";
import { listTrustedKeys } from "../src/storage/repos/trusted-keys.ts";
import { GROUP, deviceA, recovery, serviceGroup, type ServiceGroup } from "./helpers/service.ts";
import { hlcAt, makeHeader, opId, testKey } from "./helpers/signer.ts";

const b = testKey("deviceB");
const epoch = (n: number, hlc?: string) =>
  makeHeader({ group: GROUP, n, author: deviceA, trustType: "key-epoch", ...(hlc === undefined ? {} : { hlc }) });
const addB = (n: number) =>
  makeHeader({ group: GROUP, n, author: deviceA, trustType: "device-add", subject: b.publicKey });
const removeB = (n: number) =>
  makeHeader({ group: GROUP, n, author: deviceA, trustType: "device-remove", subject: b.publicKey });
const rotate = (n: number) =>
  makeHeader({ group: GROUP, n, author: deviceA, trustType: "recovery-rotate", subject: testKey("recovery2").publicKey });

describe("a batch of trust headers", () => {
  it("reads the stored trust headers and writes the trust list once", async () => {
    const calls = { loads: 0, saves: 0 };
    const counting = (db: SqliteDriver): SqliteDriver => ({
      ...db,
      all: <T>(sql: string, ...params: (string | number | null)[]) => {
        if (sql.includes("trust_type IS NOT NULL")) calls.loads++;
        return db.all<T>(sql, ...params);
      },
      run: (sql, ...params) => {
        if (sql.startsWith("DELETE FROM trusted_keys")) calls.saves++;
        return db.run(sql, ...params);
      },
    });
    const group = await serviceGroup(counting);
    Object.assign(calls, { loads: 0, saves: 0 });
    group.push([epoch(2), addB(3), epoch(4), epoch(5)]);
    expect(calls).toEqual({ loads: 1, saves: 1 });
    expect(listTrustedKeys(group.db, GROUP)).toEqual([deviceA.publicKey, b.publicKey].sort());
  });
});

describe("a header that is late only within its own batch", () => {
  it("is still replayed in order", async () => {
    const group = await serviceGroup();
    const c = testKey("deviceC");
    const byRecovery = { group: GROUP, signer: recovery, subject: b.publicKey };
    // The removal is pushed second but sorts first, so it removes nothing.
    const add = makeHeader({ ...byRecovery, n: 2, author: b, hlc: hlcAt(3_000_000), trustType: "device-add" });
    const remove = makeHeader({ ...byRecovery, n: 3, author: c, hlc: hlcAt(2_000_000), trustType: "device-remove" });
    group.push([add, remove]);
    expect(listTrustedKeys(group.db, GROUP)).toEqual([deviceA.publicKey, b.publicKey].sort());
  });
});

/** Stores `count` trust headers directly (with op 1 there are count + 1), skipping their signing. */
function fill(group: ServiceGroup, count: number): void {
  const template = epoch(2);
  group.db.exec("BEGIN");
  for (let i = 0; i < count; i++) {
    const header = { ...template, opId: opId(100 + i), hlc: hlcAt(2_000 + i) };
    const json = canonicalize(header);
    insertHeader(group.db, { group: GROUP, opId: header.opId, deviceId: header.deviceId, hlc: header.hlc, trustType: "key-epoch", json, receivedAtMs: 0 });
  }
  group.db.exec("COMMIT");
}

const LIMIT_ERROR = expect.objectContaining({ code: "quota-exceeded", message: "The group's trust header limit is reached" });

describe("the trust header limit", () => {
  it("refuses one header over the limit, but still lets the group revoke", async () => {
    const group = await serviceGroup();
    group.push([addB(2)]);
    fill(group, MAX_TRUST_HEADERS_PER_GROUP - 3); // one place left
    group.push([epoch(9_000)]);
    expect(() => group.push([epoch(9_001)])).toThrow(LIMIT_ERROR);
    group.push([removeB(9_002)]);
    group.push([rotate(9_003)]);
    expect(listTrustedKeys(group.db, GROUP)).toEqual([deviceA.publicKey]);
  });

  it("bounds the reserve too", async () => {
    const group = await serviceGroup();
    fill(group, MAX_TRUST_HEADERS_PER_GROUP + TRUST_HEADER_RESERVE - 1);
    expect(() => group.push([removeB(9_000)])).toThrow(LIMIT_ERROR);
  });
});

describe("the revocation reserve above the storage quota", () => {
  const full = async () => {
    const group = await serviceGroup();
    group.push([addB(2)]);
    const { n } = group.db.get<{ n: number }>("SELECT bytes_used AS n FROM groups") ?? { n: 0 };
    return { group, quota: n };
  };

  it("lets device-remove and recovery-rotate through, and nothing else", async () => {
    const { group, quota } = await full();
    expect(() => group.push([epoch(3)], quota)).toThrow(expect.objectContaining({ code: "quota-exceeded" }));
    group.push([removeB(4)], quota);
    group.push([rotate(5)], quota);
    expect(listTrustedKeys(group.db, GROUP)).toEqual([deviceA.publicKey]);
  });

  it("is a fixed size", async () => {
    const { group, quota } = await full();
    expect(() => group.push([removeB(3)], quota - QUOTA_RESERVE_BYTES)).toThrow(
      expect.objectContaining({ code: "quota-exceeded" }),
    );
  });
});
