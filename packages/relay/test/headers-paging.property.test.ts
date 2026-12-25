import { compareOrderKey, type OpHeader } from "@qvan-studio/facta-protocol";
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { pushHeaders, queryHeaders } from "../src/services/header-service.ts";
import { insertGroup } from "../src/storage/repos/groups.ts";
import { replaceTrustedKeys } from "../src/storage/repos/trusted-keys.ts";
import { openRelayDatabase } from "../src/storage/schema.ts";
import { groupId, hlcAt, makeHeader, testKey } from "./helpers/signer.ts";
import { tempDir } from "./helpers/test-relay.ts";

const devices = [testKey("deviceA"), testKey("deviceB"), testKey("deviceC")];
const group = groupId(7);

/** Per device a strictly increasing hlc list, drawn from a small range so devices often tie. */
const perDevice = fc.tuple(...devices.map(() => fc.uniqueArray(fc.integer({ min: 1, max: 40 }), { maxLength: 12 })));

describe("frontier paging", () => {
  it("returns every header exactly once across pages, in order-key order", async () => {
    await fc.assert(
      fc.asyncProperty(perDevice, fc.integer({ min: 1, max: 5 }), async (stamps, limit) => {
        const db = openRelayDatabase(await tempDir(), () => 0);
        try {
          insertGroup(db, { id: group, genesisJson: "{}", recoveryKey: testKey("recovery").publicKey, createdAtMs: 0 });
          replaceTrustedKeys(db, group, devices.map((d) => d.publicKey));
          const deps = { db, now: () => 0, maxGroupBytes: 1_000_000 };
          let n = 0;
          const all: OpHeader[] = [];
          devices.forEach((author, i) => {
            const headers = [...(stamps[i] ?? [])]
              .sort((x, y) => x - y)
              .map((ms) => makeHeader({ group, n: ++n, author, hlc: hlcAt(ms) }));
            if (headers.length === 0) return;
            pushHeaders(deps, { group, signer: author.publicKey, headers });
            all.push(...headers);
          });

          const seen: OpHeader[] = [];
          const since: Record<string, string> = {};
          for (let more = true, pages = 0; more; pages++) {
            expect(pages).toBeLessThanOrEqual(all.length);
            const page = queryHeaders(db, group, { since, limit });
            expect(page.headers.length).toBeLessThanOrEqual(limit);
            for (const h of page.headers) since[h.deviceId] = h.hlc;
            seen.push(...page.headers);
            more = page.more;
          }
          expect(seen).toEqual([...all].sort(compareOrderKey));
        } finally {
          db.close();
        }
      }),
      { numRuns: 40 },
    );
  });
});
