import { describe, expect, it, vi } from "vitest";
import type { Rotation } from "../../src/app/recovery-rotate.ts";
import { runRecovery } from "../../src/cli/commands/recovery.ts";
import { factaPaths } from "../../src/home/paths.ts";
import { TEST_PHRASE } from "../adapters/crypto-noble/support.ts";
import { recoveryTerminal } from "../support/recovery-terminal.ts";

/* What `facta recovery rotate` says it did. The rotation itself is a stand-in: no home, no relay. */

const outcome = vi.hoisted(() => ({ value: { inForce: true, notSent: null } as Rotation }));

vi.mock("../../src/cli/device-wire.ts", async (original) => ({
  ...(await original<object>()),
  draftRotationAt: async () => ({ phrase: TEST_PHRASE, confirmPositions: [1] }),
  rotateAt: async () => outcome.value,
}));

const IN_FORCE = "The new recovery phrase is in force. The old one no longer adds devices.";

async function rotate(value: Rotation) {
  outcome.value = value;
  const made = recoveryTerminal(factaPaths({ FACTA_HOME: "/made-up/unused" }), { answer: () => "abandon" });
  return { exit: await runRecovery(["rotate"], made.io), ...made };
}

describe("what facta recovery rotate reports", () => {
  it("claims neither phrase when the relay did not say that it has the rotation", async () => {
    const done = await rotate({ inForce: false, notSent: "made up outage" });

    expect(done.exit).toBe(1);
    expect(done.out).toEqual([]);
    expect(done.err).toEqual([
      'It is not known which recovery phrase counts now: made up outage. Keep this phrase and every one you had before until "facta sync" has worked.',
    ]);
  });

  it("does not name a sync as the way out of a refused rotation", async () => {
    const done = await rotate({ inForce: false, notSent: "the relay refused it" });

    expect(done.exit).toBe(1);
    expect(done.err).toEqual([
      "It is not known which recovery phrase counts now: the relay refused it. Keep this phrase and every one you had before: syncing again does not settle it.",
    ]);
  });

  it("says it is in force, and what has not left, when only a part is missing", async () => {
    const done = await rotate({ inForce: true, notSent: "made up outage" });

    expect(done.exit).toBe(1);
    expect(done.out).toContain(IN_FORCE);
    expect(done.err).toEqual(['The relay does not have all of it yet: made up outage. Run "facta sync".']);
  });

  it("does not send the user to a sync for a part the relay refused, when in force", async () => {
    const done = await rotate({ inForce: true, notSent: "the relay refused it" });

    expect(done.exit).toBe(1);
    expect(done.out).toContain(IN_FORCE);
    expect(done.err).toEqual([
      'The relay does not have all of it: the relay refused it. A sync does not send it again; "facta status" lists what was refused.',
    ]);
  });

  it("exits 0 when the relay has everything", async () => {
    const done = await rotate({ inForce: true, notSent: null });

    expect([done.exit, done.err]).toEqual([0, []]);
    expect(done.out).toContain(IN_FORCE);
  });
});
