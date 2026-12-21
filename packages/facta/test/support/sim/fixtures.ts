import { newUuidV7, type DeviceId, type OpId } from "../../../src/core/op/ids.ts";
import type { Op } from "../../../src/core/op/types.ts";
import {
  deviceAdd,
  deviceRemove,
  expire,
  forget,
  groupSetting,
  keyEpoch,
  pin,
  recoveryRotate,
  remember,
  revise,
  supersede,
  testDeviceId,
  touch,
  trim,
} from "../ops.ts";

/*
 * Constant ops for the simulation. Every op gets an explicit opId from `fixtureId`, so nothing here
 * depends on the shared builder counters and the same fixtures exist in every run. All HLCs are
 * below START_WALL_MS (the wall clock of replicas A and B at the start), so they are never held as
 * clock-ahead on a correct clock. Each set has strictly increasing HLCs and the sets do not overlap.
 */

export const START_WALL_MS = Date.UTC(2026, 0, 1);
const STEP_MS = 1_000;
const GENESIS_AT = START_WALL_MS - 600_000;
const BATCH_AT = START_WALL_MS - 500_000;
const LATE_AT = START_WALL_MS - 400_000;
const INTRUDER_AT = START_WALL_MS - 300_000;

export const GENESIS_RECOVERY_KEY: DeviceId = testDeviceId("sim-recovery-genesis");
export const ROTATED_RECOVERY_KEY: DeviceId = testDeviceId("sim-recovery-rotated");

export const DEVICE = {
  A: testDeviceId("sim-a"),
  B: testDeviceId("sim-b"),
  C: testDeviceId("sim-c"),
  D1: testDeviceId("sim-d1"),
  D2: testDeviceId("sim-d2"),
  DS: testDeviceId("sim-ds"),
  /** The late device: added by A during the run. */
  L: testDeviceId("sim-l"),
  /** The intruder: no DeviceAdd ever names it. */
  X: testDeviceId("sim-x"),
  /** Named by the every-type batch's DeviceAdd and DeviceRemove; never authors or signs anything. */
  DT: testDeviceId("sim-dt"),
} as const;

/** Devices whose memories the noise may touch. */
export const NOISE_DEVICES: readonly DeviceId[] = [DEVICE.A, DEVICE.B, DEVICE.C];

/** A deterministic UUIDv7; `n` makes it unique within a set. Byte 5 = 0xfe keeps these apart from the
 *  builders' own ids. */
function fixtureId(wallMs: number, n: number): OpId {
  const bytes = new Uint8Array(10);
  bytes[5] = 0xfe;
  new DataView(bytes.buffer).setUint32(6, n);
  return newUuidV7(wallMs, bytes);
}

/** A recovery-signed DeviceAdd for each device, authored by the device it adds. */
export const GENESIS_OPS: readonly Op[] = (["A", "B", "C", "D1", "D2", "DS"] as const).map((name, i) => {
  const at = GENESIS_AT + i * STEP_MS;
  return deviceAdd(DEVICE[name], {
    at,
    device: DEVICE[name],
    signer: GENESIS_RECOVERY_KEY,
    name: `device ${name}`,
    opId: fixtureId(at, i),
  });
});

function intruderOps(): Op[] {
  const at = (i: number) => INTRUDER_AT + i * STEP_MS;
  const base = fixtureId(at(0), 100);
  const opts = (i: number, opId?: OpId) => ({ at: at(i), device: DEVICE.X, opId: opId ?? fixtureId(at(i), 100 + i) });
  return [remember({ text: "intruder note" }, opts(0, base)), pin(base, true, opts(1))];
}

function lateDeviceOps(): Op[] {
  const at = (i: number) => LATE_AT + i * STEP_MS;
  const base = fixtureId(at(0), 200);
  const opts = (i: number, opId?: OpId) => ({ at: at(i), device: DEVICE.L, opId: opId ?? fixtureId(at(i), 200 + i) });
  return [
    remember({ text: "late device note" }, opts(0, base)),
    pin(base, true, opts(1)),
    touch(base, "used", opts(2)),
  ];
}

/** One op of each of the 13 types, on memories of its own, authored by D1 in dependency order. The
 *  KeyEpoch wraps to trusted devices; the RecoveryRotate is signed by the genesis recovery key and
 *  is the last op, so nothing later in the fixtures may be signed by that key. */
function everyTypeBatch(): Op[] {
  const at = (i: number) => BATCH_AT + i * STEP_MS;
  const id = (i: number) => fixtureId(at(i), 300 + i);
  const o = (i: number) => ({ at: at(i), device: DEVICE.D1, opId: id(i) });
  const [r1, v2, s, f] = [id(0), id(1), id(2), id(8)];
  const epoch = keyEpoch([DEVICE.A, DEVICE.B, DEVICE.C, DEVICE.D1, DEVICE.D2, DEVICE.DS], o(13));
  return [
    remember({ text: "batch first" }, o(0)),
    revise(r1, { text: "batch second" }, o(1)),
    remember({ text: "batch third" }, { ...o(2), source: "manual" }),
    supersede(v2, s, o(3)),
    pin(r1, true, o(4)),
    touch(r1, "used", o(5)),
    expire(r1, START_WALL_MS - 10_000_000, o(6)),
    trim(r1, o(7)),
    remember({ text: "batch to forget" }, o(8)),
    forget(f, [f], o(9)),
    groupSetting("keep", o(10)),
    deviceAdd(DEVICE.DT, { ...o(11), name: "throwaway" }),
    deviceRemove(DEVICE.DT, o(12)),
    { ...epoch, structure: { ...epoch.structure, epochId: fixtureId(at(13), 399) } },
    recoveryRotate(ROTATED_RECOVERY_KEY, { ...o(14), signer: GENESIS_RECOVERY_KEY }),
  ];
}

export const INTRUDER_OPS: readonly Op[] = intruderOps();
export const LATE_DEVICE_OPS: readonly Op[] = lateDeviceOps();
export const EVERY_TYPE_BATCH: readonly Op[] = everyTypeBatch();
/** What `inject` releases first, in this order; WorldConfig.injected follows. */
export const FIXED_INJECTED: readonly Op[] = [...INTRUDER_OPS, ...LATE_DEVICE_OPS, ...EVERY_TYPE_BATCH];
