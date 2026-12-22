import { hlcOf, opIdOf } from "./golden-headers.ts";
import { goldenKeys, type KeyName } from "./golden-keys.ts";

/*
 * trust.json. The expected results are worked out by hand from the rules in docs/design.md
 * ("Encryption and trust"): this generator does not run any replay code, so the protocol package
 * and the client core are each checked against numbers they did not produce.
 *
 *   A, B, C: devices.  R: the genesis recovery key.  R2: the rotated recovery key.
 */

const keys = goldenKeys();
const pub = (name: KeyName): string => keys[name].publicKey;
const sorted = (names: readonly KeyName[]): string[] => names.map(pub).sort();

const WALL_MS = 1_767_225_600_000;

interface Step {
  readonly type: "device-add" | "device-remove" | "key-epoch" | "recovery-rotate";
  readonly author: KeyName;
  readonly signer: KeyName;
  readonly subject?: KeyName;
}

type TrustHeaderJson = Record<string, string>;

/** Builds the sequence; the opId is `base + index` and the hlc one second apart unless `at` is set. */
function sequence(base: number, steps: readonly (Step & { readonly at?: number })[]): TrustHeaderJson[] {
  return steps.map((step, i) => ({
    opId: opIdOf(base + i),
    hlc: hlcOf(WALL_MS + (step.at ?? i + 1) * 1000),
    deviceId: pub(step.author),
    trustType: step.type,
    ...(step.subject === undefined ? {} : { subjectKey: pub(step.subject) }),
    signerKey: pub(step.signer),
  }));
}

const add = (author: KeyName, subject: KeyName, signer: KeyName = author): Step => ({ type: "device-add", author, signer, subject });
const remove = (author: KeyName, subject: KeyName, signer: KeyName = author): Step => ({ type: "device-remove", author, signer, subject });
const epoch = (author: KeyName, signer: KeyName = author): Step => ({ type: "key-epoch", author, signer });
const rotate = (author: KeyName, subject: KeyName, signer: KeyName): Step => ({ type: "recovery-rotate", author, signer, subject });

interface Expected {
  readonly recoveryKey: KeyName;
  readonly knownSigners: readonly KeyName[];
  readonly trusted: readonly KeyName[];
  readonly ignored: readonly string[];
}

function vector(name: string, root: KeyName, headers: TrustHeaderJson[], expected: Expected): Record<string, unknown> {
  return {
    name,
    root: { recoveryKey: pub(root) },
    headers,
    expected: {
      recoveryKey: pub(expected.recoveryKey),
      knownSigners: sorted(expected.knownSigners),
      trusted: sorted(expected.trusted),
      ignored: expected.ignored,
    },
  };
}

function tieBreak(): Record<string, unknown> {
  // Two ops share one hlc. The one authored by the lower deviceId sorts first and removes the
  // other author, whose add (at the same hlc) is then unauthorized and ignored.
  const [lo, hi]: [KeyName, KeyName] = pub("deviceA") < pub("deviceB") ? ["deviceA", "deviceB"] : ["deviceB", "deviceA"];
  const headers = sequence(100, [
    add(lo, lo, "recovery"),
    add(hi, hi, "recovery"),
    { ...remove(lo, hi), at: 3 },
    { ...add(hi, "deviceC"), at: 3 },
  ]);
  return vector("same-hlc-tie-break-by-device-id", "recovery", headers, {
    recoveryKey: "recovery",
    knownSigners: ["recovery", lo, hi, "deviceC"],
    trusted: [lo],
    ignored: [opIdOf(103)],
  });
}

export function goldenTrust(): readonly Record<string, unknown>[] {
  return [
    vector("first-device", "recovery", sequence(1, [add("deviceA", "deviceA", "recovery")]), {
      recoveryKey: "recovery", knownSigners: ["recovery", "deviceA"], trusted: ["deviceA"], ignored: [],
    }),
    vector("pairing-add", "recovery", sequence(10, [add("deviceA", "deviceA", "recovery"), add("deviceA", "deviceB")]), {
      recoveryKey: "recovery", knownSigners: ["recovery", "deviceA", "deviceB"], trusted: ["deviceA", "deviceB"], ignored: [],
    }),
    vector("remove", "recovery", sequence(20, [add("deviceA", "deviceA", "recovery"), add("deviceA", "deviceB"), remove("deviceA", "deviceB")]), {
      recoveryKey: "recovery", knownSigners: ["recovery", "deviceA", "deviceB"], trusted: ["deviceA"], ignored: [],
    }),
    vector(
      "add-signed-by-removed-device-is-ignored", "recovery",
      sequence(30, [add("deviceA", "deviceA", "recovery"), add("deviceA", "deviceB"), remove("deviceA", "deviceB"), add("deviceB", "deviceC")]),
      { recoveryKey: "recovery", knownSigners: ["recovery", "deviceA", "deviceB", "deviceC"], trusted: ["deviceA"], ignored: [opIdOf(33)] },
    ),
    vector(
      "recovery-add-after-all-devices-removed", "recovery",
      sequence(40, [add("deviceA", "deviceA", "recovery"), remove("deviceA", "deviceA"), add("deviceB", "deviceB", "recovery")]),
      { recoveryKey: "recovery", knownSigners: ["recovery", "deviceA", "deviceB"], trusted: ["deviceB"], ignored: [] },
    ),
    vector(
      "old-recovery-key-ignored-after-rotate", "recovery",
      sequence(50, [add("deviceA", "deviceA", "recovery"), rotate("deviceA", "recovery2", "recovery"), add("deviceB", "deviceB", "recovery"), add("deviceC", "deviceC", "recovery2")]),
      { recoveryKey: "recovery2", knownSigners: ["recovery", "recovery2", "deviceA", "deviceB", "deviceC"], trusted: ["deviceA", "deviceC"], ignored: [opIdOf(52)] },
    ),
    vector(
      "key-epoch-needs-a-trusted-device", "recovery",
      sequence(60, [add("deviceA", "deviceA", "recovery"), epoch("deviceA"), epoch("deviceC"), epoch("deviceA", "recovery")]),
      { recoveryKey: "recovery", knownSigners: ["recovery", "deviceA"], trusted: ["deviceA"], ignored: [opIdOf(62), opIdOf(63)] },
    ),
    vector(
      "device-reset", "recovery",
      sequence(70, [add("deviceA", "deviceA", "recovery"), add("deviceC", "deviceC", "deviceA"), remove("deviceC", "deviceA")]),
      { recoveryKey: "recovery", knownSigners: ["recovery", "deviceA", "deviceC"], trusted: ["deviceC"], ignored: [] },
    ),
    tieBreak(),
  ];
}
