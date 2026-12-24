import { beforeEach } from "vitest";
import { createMemoryRelay, type MemoryRelay } from "../../src/adapters/transport-memory/index.ts";
import { pairJoiner, type JoinerDeps } from "../../src/app/join.ts";
import { absorbKeyEpochs } from "../../src/app/key-epochs.ts";
import { pairInitiator } from "../../src/app/pair.ts";
import type { PairingDeps, PairResult, PairUi } from "../../src/app/pairing-channel.ts";
import { buildOp } from "../../src/app/build-op.ts";
import { commitOps } from "../../src/app/commit.ts";
import { commitDeviceAdd } from "../../src/app/trust-ops.ts";
import { useTempDirs } from "../support/temp-dir.ts";
import { makeReplica, START, startGroup, type Replica } from "./sync/replica.ts";

/* Two replicas over one in-memory relay, and the two halves of a pairing run against each other. */

export const RELAY_URL = "https://relay.example.com";

export interface Screen {
  readonly ui: PairUi;
  readonly codes: string[];
  readonly sas: string[];
  readonly lines: string[];
  readonly questions: string[];
}

export function screen(answer: (sas: string) => Promise<boolean | null> = async () => true, confirms = true): Screen {
  const made: Screen = {
    codes: [],
    sas: [],
    lines: [],
    questions: [],
    ui: {
      showCode: (code) => void made.codes.push(code),
      confirmSas: async (sas) => {
        made.sas.push(sas);
        return answer(sas);
      },
      confirm: async (question) => {
        made.questions.push(question);
        return confirms;
      },
      write: (line) => void made.lines.push(line),
    },
  };
  return made;
}

export const until = async (ready: () => boolean): Promise<void> => {
  while (!ready()) await new Promise((resolve) => setTimeout(resolve, 1));
};

export interface Side {
  readonly replica: Replica;
  deps(overrides?: Partial<PairingDeps>): PairingDeps;
}

export function usePairingWorld() {
  const tempDir = useTempDirs();
  let relay: MemoryRelay;
  beforeEach(() => {
    relay = createMemoryRelay();
  });
  const connect = (r: Replica) => relay.transportFor({ deviceId: r.deviceId, syncGroupId: r.syncGroupId() });
  const side = async (): Promise<Side> => {
    const replica = await makeReplica(await tempDir(), (client) => relay.transportFor(client));
    // A new service per call: the group id changes when a device joins.
    const service = () => replica.restart(connect(replica));
    const deps = (overrides: Partial<PairingDeps> = {}): PairingDeps => ({
      crypto: replica.crypto,
      store: replica.store,
      clock: replica.clock,
      mailbox: connect(replica).pairing,
      sync: {
        addDevice: (structure) =>
          commitDeviceAdd(
            { store: replica.store, clock: replica.clock, deviceId: replica.deviceId, syncGroupId: replica.syncGroupId() },
            structure,
          ),
        push: () => service().push(),
        pull: () => service().pull(),
        run: async () => {
          await service().registerGroup();
          await service().syncOnce();
        },
      },
      deviceId: replica.deviceId,
      sleep: () => new Promise((resolve) => setTimeout(resolve, 1)),
      signal: new AbortController().signal,
      log: () => undefined,
      ...overrides,
    });
    return { replica, deps };
  };
  return {
    relay: () => relay,
    side,
    /** A first device with a registered group. */
    async host(): Promise<Side> {
      const made = await side();
      await startGroup(made.replica);
      await made.replica.sync.registerGroup();
      return made;
    },
  };
}

export interface RelaySettings {
  /** The URL of each `hold`. */
  readonly held: string[];
  readonly saved: string[];
  /** The DeviceAdd each `save` named. */
  readonly checking: string[];
  resumed: number;
  restored: number;
  hold: JoinerDeps["relay"]["hold"];
  save: JoinerDeps["relay"]["save"];
  resume: JoinerDeps["relay"]["resume"];
  restore: JoinerDeps["relay"]["restore"];
}

export function relaySettings(): RelaySettings {
  const made: RelaySettings = {
    held: [],
    saved: [],
    checking: [],
    resumed: 0,
    restored: 0,
    hold: async (url) => void made.held.push(url),
    save: async (url, deviceAddOpId) => void (made.saved.push(url), made.checking.push(deviceAddOpId)),
    resume: async () => void (made.resumed += 1),
    restore: async () => void (made.restored += 1),
  };
  return made;
}

export interface Run {
  readonly a?: Partial<PairingDeps>;
  readonly j?: Partial<JoinerDeps>;
  readonly screenA?: Screen;
  readonly screenJ?: Screen;
  readonly settings?: RelaySettings;
}

/** Both commands at once, the joiner typing the code the initiator shows. */
export async function runPairing(a: Side, j: Side, run: Run = {}) {
  const screenA = run.screenA ?? screen();
  const screenJ = run.screenJ ?? screen();
  const settings = run.settings ?? relaySettings();
  const initiator = pairInitiator(a.deps(run.a), screenA.ui);
  const joiner = until(() => screenA.codes.length > 0).then(() =>
    pairJoiner(
      { ...j.deps(), deviceName: "desktop", relay: settings, ...run.j },
      screenJ.ui,
      { code: screenA.codes[0] as string, relayUrl: RELAY_URL },
    ),
  );
  const [resultA, resultJ]: PairResult[] = await Promise.all([initiator, joiner]);
  return { a: resultA as PairResult, j: resultJ as PairResult, screenA, screenJ, settings };
}

const appDeps = (r: Replica) => ({ clock: r.clock, device: { deviceId: r.deviceId, syncGroupId: r.syncGroupId() } });

/** What a re-key does: a new epoch, wrapped to `recipients` and the recovery key, then taken up. */
export async function rotate(from: Replica, recipients: readonly Replica[]): Promise<string> {
  const epochId = await from.crypto.createEpoch();
  const recovery = from.crypto.group()!.recovery;
  const wrappedKeys = [
    ...recipients.map((to) => ({
      recipient: to.deviceId,
      wrapped: from.crypto.wrapKey(epochId, to.crypto.device().kemPublicKey),
    })),
    { recipient: recovery.signPublicKey, wrapped: from.crypto.wrapKey(epochId, recovery.kemPublicKey) },
  ];
  await commitOps(from.store, [buildOp(appDeps(from), { type: "key-epoch/v1", epochId, wrappedKeys }, null)]);
  await absorbKeyEpochs({ store: from.store, crypto: from.crypto, localDeviceId: from.deviceId, log: () => undefined });
  return epochId;
}

export { START };
