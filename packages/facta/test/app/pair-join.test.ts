import { describe, expect, it } from "vitest";
import { pairJoiner } from "../../src/app/join.ts";
import { pairInitiator } from "../../src/app/pair.ts";
import { TransportError, type Crypto, type PairingMailbox } from "../../src/core/ports/index.ts";
import { CTX, SCOPE, startGroup } from "./sync/replica.ts";
import { NOT_ADMITTED } from "../../src/app/admission.ts";
import { relaySettings, RELAY_URL, rotate, runPairing, screen, until, usePairingWorld, type Side } from "./pairing-world.ts";

const remember = async ({ replica }: Side, text: string) =>
  (await replica.memory.remember(CTX, { text, scope: SCOPE, source: "manual" })).id;
const textOf = async ({ replica }: Side, id: string) => (await replica.store.memories.get(id))?.content?.text;
const opIds = async ({ replica }: Side) => (await replica.store.ops.since({}, 1000)).ops.map((op) => op.opId);
const MISMATCH = { status: "aborted", reason: "codes-dont-match" };

/** The mailbox with every write recorded. */
function recording(mailbox: PairingMailbox, written: string[]): PairingMailbox {
  return {
    ...mailbox,
    putSlot: (id, slot, body) => {
      written.push(slot);
      return mailbox.putSlot(id, slot, body);
    },
  };
}

describe("pairing two devices", () => {
  const world = usePairingWorld();

  it("shows the same six digits, adds the device and gives it every epoch, older ones included", async () => {
    const a = await world.host();
    const j = await world.side();
    const oldEpoch = a.replica.crypto.currentEpochId() as string;
    const old = await remember(a, "Sealed under the first epoch");
    await a.replica.sync.push();
    const newEpoch = await rotate(a.replica, [a.replica]);
    const recent = await remember(a, "Sealed under the second epoch");

    const run = await runPairing(a, j);

    expect(run.a).toEqual({ status: "paired", deviceId: j.replica.deviceId });
    expect(run.j).toEqual({ status: "paired", deviceId: j.replica.deviceId });
    expect(run.screenA.sas).toEqual(run.screenJ.sas);
    expect(run.screenA.sas[0]).toMatch(/^[0-9]{6}$/);
    expect(j.replica.crypto.group()).toEqual(a.replica.crypto.group());
    expect([...j.replica.crypto.epochIds()].sort()).toEqual([oldEpoch, newEpoch].sort());
    expect(j.replica.crypto.currentEpochId()).toBe(newEpoch);
    expect(await textOf(j, old)).toBe("Sealed under the first epoch");
    expect(await textOf(j, recent)).toBe("Sealed under the second epoch");
    expect(await j.replica.store.sync.pending()).toEqual([]);
    expect(run.settings).toMatchObject({ saved: [RELAY_URL], resumed: 1 });
    const added = (await a.replica.store.ops.groupOps()).filter((op) => op.structure.type === "device-add/v1").at(-1);
    expect(run.settings.checking).toEqual([added?.opId]);
    expect(run.screenJ.lines).toEqual([]);
  });

  it("pushes the DeviceAdd before the grant leaves, and nothing long-term before the codes are confirmed", async () => {
    const a = await world.host();
    const j = await world.side();
    const written: string[] = [];
    const atGrant: number[] = [];
    const mailboxA = a.deps().mailbox;
    const spied: PairingMailbox = {
      ...mailboxA,
      putSlot: async (id, slot, body) => {
        written.push(slot);
        if (slot === "a-grant") atGrant.push((await a.replica.store.sync.outbox(a.replica.deviceId, 10)).length);
        return mailboxA.putSlot(id, slot, body);
      },
    };
    let beforeAnswer: string[] = [];
    const screenJ = screen(async () => {
      beforeAnswer = [...written];
      return true;
    });

    await runPairing(a, j, { a: { mailbox: spied }, j: { mailbox: recording(j.deps().mailbox, written) }, screenJ });

    expect(atGrant).toEqual([0]); // nothing of A's was still waiting to be pushed
    expect(beforeAnswer).not.toContain("j-identity");
    expect(beforeAnswer).not.toContain("a-grant");
    expect(written).toEqual(["j-commit", "a-reveal", "j-reveal", "a-encap", "j-nonce", "j-identity", "a-grant"]);
  });

  it.each(["initiator", "joiner"] as const)("aborts both sides when the %s says the codes differ", async (who) => {
    const a = await world.host();
    const j = await world.side();
    const before = await opIds(a);
    const written: string[] = [];
    const no = screen(async () => false);

    const run = await runPairing(a, j, {
      a: { mailbox: recording(a.deps().mailbox, written) },
      ...(who === "initiator" ? { screenA: no } : { screenJ: no }),
    });

    expect(run.a).toEqual(MISMATCH);
    expect(run.j).toEqual(MISMATCH);
    expect(written).not.toContain("a-grant");
    expect(await opIds(a)).toEqual(before);
    expect(j.replica.crypto.group()).toBeNull();
    expect(run.settings.saved).toEqual([]);
  });

  it("lets a joiner give up its own unregistered group, keeping what it wrote", async () => {
    const a = await world.host();
    const j = await world.side();
    const mine = await remember(j, "Written before joining");
    await startGroup(j.replica);
    const bootstrap = (j.replica.crypto.pendingBootstrap()?.ops ?? []).map((op) => op.header.opId);
    const own = j.replica.crypto.group();

    const run = await runPairing(a, j);

    expect(run.screenJ.questions[0]).toContain("Discard it");
    expect(run.j).toMatchObject({ status: "paired" });
    expect(j.replica.crypto.group()).not.toEqual(own);
    expect(j.replica.crypto.pendingBootstrap()).toBeNull();
    expect(await opIds(j)).not.toEqual(expect.arrayContaining(bootstrap));
    await a.replica.restart().pull();
    expect(await textOf(a, mine)).toBe("Written before joining");
    expect(await j.replica.store.sync.rejected(10)).toEqual([]);
  });

  it("keeps the joiner's own group when the pairing aborts", async () => {
    const a = await world.host();
    const j = await world.side();
    await startGroup(j.replica);
    const own = j.replica.crypto.group();

    const run = await runPairing(a, j, { screenA: screen(async () => false) });

    expect(run.j).toEqual(MISMATCH);
    expect(j.replica.crypto.group()).toEqual(own);
    expect(j.replica.crypto.pendingBootstrap()).not.toBeNull();
  });

  const refusal = (j: Side, confirms = true) =>
    pairJoiner({ ...j.deps(), deviceName: "desktop", relay: relaySettings() }, screen(undefined, confirms).ui, {
      code: "0".repeat(26),
      relayUrl: RELAY_URL,
    });

  it("refuses a joiner whose group a relay knows", async () => {
    const j = await world.host();
    const before = j.replica.crypto.group();
    await expect(refusal(j)).rejects.toThrow("This device already belongs to a sync group.");
    expect(j.replica.crypto.group()).toEqual(before);
  });

  it("does nothing when the joiner will not discard its group", async () => {
    const j = await world.side();
    await startGroup(j.replica);
    await expect(refusal(j, false)).rejects.toThrow("Nothing was changed.");
    expect(j.replica.crypto.pendingBootstrap()).not.toBeNull();
  });

  it("refuses to pair from a device without a sync group", async () => {
    const a = await world.side();
    await expect(pairInitiator(a.deps({ sync: { addDevice: async () => "", push: async () => 0, pull: async () => 0, run: async () => 0 } }), screen().ui))
      .rejects.toThrow("no sync group");
  });

  /** A sleep that moves the replica's clock, so a poll reaches the mailbox's end at once. */
  const fastForward = (side: Side) => ({ sleep: async () => side.replica.clock.advance(60_000) });

  it("times out when nobody joins, and tells the mailbox", async () => {
    const a = await world.host();
    const written: string[] = [];
    const deps = a.deps({ ...fastForward(a), mailbox: recording(a.deps().mailbox, written) });
    expect(await pairInitiator(deps, screen().ui)).toEqual({ status: "aborted", reason: "timeout" });
    expect(written).toEqual(["a-abort"]);
  });

  it("says so when the code is not known to the relay", async () => {
    const j = await world.side();
    const shown = screen();
    const result = await pairJoiner({ ...j.deps(), deviceName: "d", relay: relaySettings() }, shown.ui, {
      code: "0".repeat(26),
      relayUrl: RELAY_URL,
    });
    expect(result).toEqual({ status: "aborted", reason: "timeout" });
    expect(shown.lines.join()).toContain("not known to the relay");
  });

  it("fails the real joiner when a third party wrote its commitment first", async () => {
    const a = await world.host();
    const j = await world.side();
    const shown = screen();
    const stop = new AbortController();
    const initiator = pairInitiator(a.deps({ signal: stop.signal }), shown.ui);
    await until(() => shown.codes.length > 0);
    const code = shown.codes[0] as string;
    const written: string[] = [];
    await j.deps().mailbox.putSlot(code, "j-commit", { v: 1, commitment: "A".repeat(43) });
    const result = await pairJoiner(
      { ...j.deps(), mailbox: recording(j.deps().mailbox, written), deviceName: "d", relay: relaySettings() },
      screen().ui,
      { code, relayUrl: RELAY_URL },
    );
    expect(result).toEqual({ status: "aborted", reason: "code-in-use" });
    expect(written).toEqual(["j-commit"]); // no abort: the slot's owner is someone else
    stop.abort();
    expect(await initiator).toEqual({ status: "aborted", reason: "cancelled" });
  });

  it("tells the other side when one is interrupted", async () => {
    const a = await world.host();
    const j = await world.side();
    const stop = new AbortController();
    const interrupted = screen(async () => {
      stop.abort();
      return null;
    });
    const run = await runPairing(a, j, { a: { signal: stop.signal }, screenA: interrupted });
    expect(run.a).toEqual({ status: "aborted", reason: "cancelled" });
    expect(run.j).toEqual({ status: "aborted", reason: "cancelled" });
  });

  it.each([
    ["the commitment", "j-commit"],
    ["the key", "j-reveal"],
    ["the nonce", "j-nonce"],
  ] as const)("aborts with protocol-error when %s does not fit the commitment", async (_what, slot) => {
    const a = await world.host();
    const j = await world.side();
    const mailbox = a.deps().mailbox;
    const before = await opIds(a);
    const other = "B".repeat(43);
    // A valid key, so that only the commitment check can refuse it.
    const otherKey = j.replica.crypto.pairing.newEphemeral().kemPublicKey;
    const changes = { "j-commit": { commitment: other }, "j-reveal": { kemPublicKey: otherKey }, "j-nonce": { nonce: other } };
    const altered: PairingMailbox = {
      ...mailbox,
      getSlot: async (id, name) => {
        const message = await mailbox.getSlot(id, name);
        if (name !== slot || message === null || typeof message === "string") return message;
        return { ...message, ...changes[slot] } as never;
      },
    };
    const written: string[] = [];
    const run = await runPairing(a, j, { a: { mailbox: recording(altered, written) } });
    expect(run.a).toEqual({ status: "aborted", reason: "protocol-error" });
    expect(run.j).toEqual({ status: "aborted", reason: "protocol-error" });
    expect(run.screenA.sas).toEqual([]);
    expect(written).toContain("a-abort");
    expect(written).not.toContain("a-grant");
    expect(await mailbox.getSlot(run.screenA.codes[0] as string, "a-abort")).toEqual({ v: 1, reason: "protocol-error" });
    expect(await opIds(a)).toEqual(before);
  });

  it("takes nothing up from a grant whose signature does not check", async () => {
    const a = await world.host();
    const j = await world.side();
    const { pairing } = a.replica.crypto;
    const forged: Crypto = {
      ...a.replica.crypto,
      pairing: {
        ...pairing,
        session: (secret, hash) => {
          const real = pairing.session(secret, hash);
          return { ...real, signGrant: (grant) => ({ ...real.signGrant(grant), signature: "A".repeat(86) }) };
        },
      },
    };
    const run = await runPairing(a, j, { a: { crypto: forged } });
    expect(run.j).toEqual({ status: "aborted", reason: "protocol-error" });
    expect(j.replica.crypto.group()).toBeNull();
    expect(j.replica.crypto.epochIds()).toEqual([]);
    expect(run.settings.saved).toEqual([]);
  });

  it("does not add a device that claims to be this one", async () => {
    const a = await world.host();
    const j = await world.side();
    const before = await opIds(a);
    const claimed = { deviceId: a.replica.deviceId, kemPublicKey: j.replica.crypto.device().kemPublicKey };
    const posing: Crypto = { ...j.replica.crypto, device: () => claimed };
    const stop = new AbortController();
    const run = await runPairing(a, j, { j: { crypto: posing, signal: stop.signal } });
    expect(run.a).toEqual({ status: "aborted", reason: "protocol-error" });
    expect(run.j).toEqual({ status: "aborted", reason: "protocol-error" });
    expect(await opIds(a)).toEqual(before);
  });

  it("waits out a relay that is busy or away while polling", async () => {
    const a = await world.host();
    const j = await world.side();
    const mailbox = a.deps().mailbox;
    const failures = [new TransportError("rate-limited", "busy", 429, 1_000), new TransportError("offline", "away")];
    const flaky: PairingMailbox = {
      ...mailbox,
      getSlot: async (id, slot) => {
        const failure = failures.shift();
        if (failure !== undefined) throw failure;
        return mailbox.getSlot(id, slot);
      },
    };
    const run = await runPairing(a, j, { a: { mailbox: flaky } });
    expect(failures).toEqual([]);
    expect(run.a).toMatchObject({ status: "paired" });
    expect(run.j).toMatchObject({ status: "paired" });
  });

  it("fails and leaves sync paused when the pulled log does not show the DeviceAdd", async () => {
    const a = await world.host();
    const j = await world.side();
    const settings = relaySettings();
    const pairing = runPairing(a, j, {
      j: { sync: { addDevice: async () => "", push: async () => 0, pull: async () => 0, run: async () => 0 } },
      settings,
    });
    await expect(pairing).rejects.toThrow("Sync stays paused");
    expect(settings).toMatchObject({ saved: [RELAY_URL], resumed: 0, restored: 0 });
  });

  it("fails too when it is the daemon's own pull that finds the DeviceAdd missing", async () => {
    const a = await world.host();
    const j = await world.side();
    const pull = j.deps().sync.pull;
    const sync = {
      ...j.deps().sync,
      pull: async () => {
        await pull();
        throw new Error(NOT_ADMITTED);
      },
    };
    const store = { ...j.replica.store, ops: { ...j.replica.store.ops, groupOps: async () => [] } };

    await expect(runPairing(a, j, { j: { sync, store } })).rejects.toThrow("Sync stays paused");
  });
});
