/*
 * The relay applies a header that sorts after all stored ones as one step, and replays everything
 * for a late one. Both must give what replayTrust gives over the same headers.
 */
import { replayTrust, type OpHeader, type TrustType } from "@qvan-studio/facta-protocol";
import * as fc from "fast-check";
import { expect, it } from "vitest";
import { getGroup } from "../src/storage/repos/groups.ts";
import { listTrustedKeys } from "../src/storage/repos/trusted-keys.ts";
import { GROUP, deviceA, recovery, serviceGroup, type ServiceGroup } from "./helpers/service.ts";
import { hlcAt, makeHeader, testKey, type TestKey } from "./helpers/signer.ts";

const devices = [deviceA, testKey("deviceB"), testKey("deviceC")];
const signers = [...devices, recovery, testKey("recovery2")];
const TYPES: readonly TrustType[] = ["device-add", "device-remove", "key-epoch", "recovery-rotate"];

const op = fc.record({
  type: fc.constantFrom(...TYPES),
  author: fc.constantFrom(...devices), // used when the recovery key signs
  subject: fc.constantFrom(...signers),
  time: fc.integer({ min: 1, max: 60 }), // out of order often: late headers
});
/** One push request: a single signer, as a real client sends it. */
const request = fc.record({ signer: fc.constantFrom(...signers), ops: fc.array(op, { minLength: 1, maxLength: 4 }) });

interface Spec {
  readonly type: TrustType;
  readonly author: TestKey;
  readonly subject: TestKey;
  readonly time: number;
}

function headerFor(signer: TestKey, spec: Spec, n: number): OpHeader {
  const author = devices.includes(signer) ? signer : spec.author;
  const subject = spec.type === "key-epoch" ? {} : { subject: spec.subject.publicKey };
  return makeHeader({ group: GROUP, n, author, signer, hlc: hlcAt(2_000_000 + spec.time, n), trustType: spec.type, ...subject });
}

/** The headers of `headers` the relay takes when each is pushed on its own. */
function pushSingly(group: ServiceGroup, headers: readonly OpHeader[]): OpHeader[] {
  return headers.filter((header) => {
    try {
      group.push([header]);
      return true;
    } catch (error) {
      expect((error as { code: string }).code).toMatch(/^(forbidden|out-of-order)$/);
      return false;
    }
  });
}

const firstAdd = makeHeader({ group: GROUP, n: 1, author: deviceA, signer: recovery, trustType: "device-add", subject: deviceA.publicKey });

it("keeps the same trust list as a full replay, pushed singly or in batches, in order or late", async () => {
  await fc.assert(
    fc.asyncProperty(fc.array(request, { maxLength: 5 }), async (requests) => {
      const [single, batched] = [await serviceGroup(), await serviceGroup()];
      const stored: OpHeader[] = [firstAdd];
      let n = 1;
      for (const { signer, ops } of requests) {
        const accepted = pushSingly(single, ops.map((spec) => headerFor(signer, spec, ++n)));
        if (accepted.length > 0) batched.push(accepted);
        stored.push(...accepted);
        const expected = replayTrust({ recoveryKey: recovery.publicKey }, stored);
        for (const { db } of [single, batched]) {
          expect(listTrustedKeys(db, GROUP)).toEqual(expected.trusted);
          expect(getGroup(db, GROUP)?.recoveryKey).toBe(expected.recoveryKey);
        }
      }
    }),
    { numRuns: 60 },
  );
}, 60_000); // two databases per run, and shrinking a failure takes many runs
