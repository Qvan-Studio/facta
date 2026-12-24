/* A group in a fresh database, for tests that call the push service without HTTP. */
import { canonicalize, type OpHeader } from "@qvan-studio/facta-protocol";
import { afterEach } from "vitest";
import { pushHeaders } from "../../src/services/header-service.ts";
import { insertGroup } from "../../src/storage/repos/groups.ts";
import { insertHeader } from "../../src/storage/repos/headers.ts";
import type { SqliteDriver } from "../../src/storage/driver.ts";
import { openRelayDatabase } from "../../src/storage/schema.ts";
import { groupId, hlcAt, makeGenesis, makeHeader, opId, testKey } from "./signer.ts";
import { tempDir } from "./test-relay.ts";

const opened: SqliteDriver[] = [];
afterEach(() => opened.splice(0).forEach((db) => db.close()));

export const GROUP = groupId(7);
export const deviceA = testKey("deviceA");
export const recovery = testKey("recovery");

export interface ServiceGroup {
  readonly db: SqliteDriver;
  /** Pushes as one batch, signed (as a request) by the first header's signer. */
  push(headers: readonly OpHeader[], maxGroupBytes?: number): void;
}

/** The group with `deviceA` added by the recovery key as op 1. */
export async function serviceGroup(wrap: (db: SqliteDriver) => SqliteDriver = (db) => db): Promise<ServiceGroup> {
  const db = openRelayDatabase(await tempDir(), () => 0);
  opened.push(db);
  const genesisJson = canonicalize(makeGenesis(GROUP, recovery));
  insertGroup(db, { id: GROUP, genesisJson, recoveryKey: recovery.publicKey, createdAtMs: 0 });
  const wrapped = wrap(db);
  const group: ServiceGroup = {
    db,
    push(headers, maxGroupBytes = 1_000_000_000) {
      const signer = headers[0]?.signerKey ?? headers[0]?.deviceId ?? "";
      pushHeaders({ db: wrapped, now: () => 0, maxGroupBytes }, { group: GROUP, signer, headers });
    },
  };
  group.push([makeHeader({ group: GROUP, n: 1, author: deviceA, signer: recovery, trustType: "device-add", subject: deviceA.publicKey })]);
  return group;
}

/** Stores `count` more trust headers directly, skipping their signing. */
export function fill({ db }: Pick<ServiceGroup, "db">, count: number): void {
  const template = makeHeader({ group: GROUP, n: 2, author: deviceA, trustType: "key-epoch" });
  db.exec("BEGIN");
  for (let i = 0; i < count; i++) {
    const header = { ...template, opId: opId(100 + i), hlc: hlcAt(2_000 + i) };
    const { opId: id, deviceId, hlc } = header;
    const json = canonicalize(header);
    insertHeader(db, { group: GROUP, opId: id, deviceId, hlc, trustType: "key-epoch", structureReserve: false, json, receivedAtMs: 0 });
  }
  db.exec("COMMIT");
}
