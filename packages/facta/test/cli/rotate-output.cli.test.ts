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
  it("says the new phrase is in force only when the relay has the rotation", async () => {
    const done = await rotate({ inForce: false, notSent: "made up outage" });

    expect(done.exit).toBe(1);
    expect(done.out).toEqual([]);
    expect(done.err).toEqual([
      "The relay does not know yet: made up outage. Keep both phrases: the old one counts until " +
        '"facta sync" has worked, and the new one from then on.',
    ]);
  });

  it("says it is in force, and what has not left, when only a part is missing", async () => {
    const done = await rotate({ inForce: true, notSent: "made up outage" });

    expect(done.exit).toBe(1);
    expect(done.out).toContain(IN_FORCE);
    expect(done.err).toEqual(['The relay does not have all of it yet: made up outage. Run "facta sync".']);
  });

  it("exits 0 when the relay has everything", async () => {
    const done = await rotate({ inForce: true, notSent: null });

    expect([done.exit, done.err]).toEqual([0, []]);
    expect(done.out).toContain(IN_FORCE);
  });
});
