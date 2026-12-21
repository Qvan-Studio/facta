import * as fc from "fast-check";
import { decodeHlc } from "../../../../src/core/hlc.ts";
import { newUuidV7, type DeviceId, type MemoryId, type OpId } from "../../../../src/core/op/ids.ts";
import { compareOrderKey, type OrderKeyed } from "../../../../src/core/op/order.ts";
import type { MemorySource, Op } from "../../../../src/core/op/types.ts";
import { testDeviceId } from "../../ops.ts";
import { DEVICE, START_WALL_MS } from "../fixtures.ts";
import type { ReplicaView } from "../view.ts";

/*
 * Scenario generators: each draws a few ops for one apply-rules row and computes the expected
 * outcome from its own parameters, never from the reducer. Everything is derived from drawn values
 * (ids, times), so the same seed and path always give byte-identical ops and shrinking works.
 */

export type ComponentView = ReplicaView["components"][number];
export type ChainView = ComponentView["chains"][number];
export type VersionView = ComponentView["versions"][number];

export interface Scenario {
  readonly row: string; // the apply-rules situation verbatim, or the rule name
  readonly ops: readonly Op[]; // authored by pseudo-devices D1, D2, DS (and L2 for lateDevice)
  readonly reservedIds: readonly MemoryId[]; // every memory the scenario creates
  /** `applied` is every op any replica applied (the converged op set): only group-wide rules need it. */
  readonly expect: (view: ReplicaView, applied: readonly Op[]) => void;
}

/** A generator for one scenario family. `slot` keeps ids apart when several scenarios share a run.
 *  With `future` false, DS has no shift: every op stays within the 5 minute drift cap at the start,
 *  so no replica ever holds it as clock-ahead (see `scenariosArbFor` for why a run needs that). */
export type ScenarioGen = (slot: number, future?: boolean) => fc.Arbitrary<Scenario>;

export function keyOf(op: Op): OrderKeyed {
  return { hlc: op.hlc, deviceId: op.deviceId, opId: op.opId };
}

export function wallOf(op: Op): number {
  return decodeHlc(op.hlc).wallMs;
}

/** The ops sorted by order key, ascending. */
export function byKey<T extends OrderKeyed>(ops: readonly T[]): T[] {
  return [...ops].sort(compareOrderKey);
}

export function lowest<T extends OrderKeyed>(ops: readonly T[]): T {
  return byKey(ops)[0]!;
}

export function highest<T extends OrderKeyed>(ops: readonly T[]): T {
  return byKey(ops).at(-1)!;
}

/** The component in `view` containing version `id`; throws (fails the test) if none. */
export function findComponent(view: ReplicaView, id: MemoryId): ComponentView {
  const found = view.components.find((c) => c.versions.some((v) => v.id === id));
  if (found === undefined) throw new Error(`no component contains version ${id}`);
  return found;
}

export function versionOf(component: ComponentView, id: MemoryId): VersionView {
  const found = component.versions.find((v) => v.id === id);
  if (found === undefined) throw new Error(`version ${id} is not in component ${component.componentId}`);
  return found;
}

/** The chain holding non-forgotten version `id`; throws if it is in none. */
export function chainHolding(component: ComponentView, id: MemoryId): ChainView {
  const found = component.chains.find((c) => c.versionIds.includes(id));
  if (found === undefined) throw new Error(`version ${id} is in no chain of component ${component.componentId}`);
  return found;
}

// ---- drawing -------------------------------------------------------------------------------

export type Author = "D1" | "D2" | "DS" | "L2";

/** The late device of `lateDevice`: distinct from the harness's L (added by A) and intruder X. */
export const DEVICE_L2: DeviceId = testDeviceId("sim-l2");

const DEVICE_OF: Readonly<Record<Author, DeviceId>> = { D1: DEVICE.D1, D2: DEVICE.D2, DS: DEVICE.DS, L2: DEVICE_L2 };

const MAX_OFFSET_MS = 240_000; // D1, D2 and L2 ops stay inside the 5 minute drift cap at the start
const MIN_SHIFT_MS = 6 * 60_000; // DS ops are held as clock-ahead until the final 30 minute tick
const MAX_SHIFT_MS = 16 * 60_000; // shift + MAX_OFFSET_MS <= 20 minutes
const MAX_U32 = 2 ** 32 - 1;

export const authorArb: fc.Arbitrary<Author> = fc.constantFrom<Author>("D1", "D2", "DS");
export const sourceArb: fc.Arbitrary<MemorySource> = fc.constantFrom<MemorySource>("manual", "agent", "extracted");
/** Small offsets make equal wall times (ties broken by device, then opId) common. */
export const offsetArb: fc.Arbitrary<number> = fc.oneof(
  { weight: 1, arbitrary: fc.integer({ min: 0, max: 3 }) },
  { weight: 3, arbitrary: fc.integer({ min: 0, max: MAX_OFFSET_MS }) },
);

export interface Stamp {
  readonly at: number; // wall ms of the HLC
  readonly device: DeviceId;
  readonly opId: OpId;
}

/** `stamp(author, offsetMs, deps)`: the time, device and id of the next op. The wall time is the
 *  world start plus the offset (plus the DS shift for DS), raised to one ms past every dep so an op
 *  that names a version is always after the op that created it. Deps are only given when the row
 *  is not about concurrency. */
export interface Stamper {
  (author: Author, offsetMs: number, deps?: readonly Op[]): Stamp;
  /** What DS adds to its offsets: a row that needs an exact wall time subtracts it for DS. */
  readonly shiftMs: number;
}

interface Base {
  readonly seed: number;
  readonly shiftMs: number;
}

const baseArb: fc.Arbitrary<Base> = fc.record({
  seed: fc.integer({ min: 0, max: MAX_U32 }),
  shiftMs: fc.integer({ min: MIN_SHIFT_MS, max: MAX_SHIFT_MS }),
});

/** A UUIDv7 from drawn values only. Bytes 0 and 2 lose bits in the layout, so the 32-bit seed sits
 *  in bytes 3 to 6, then the op's index, the family code and the slot. */
function scenarioId(wallMs: number, base: Base, code: number, slot: number, index: number): OpId {
  const bytes = new Uint8Array(10);
  new DataView(bytes.buffer).setUint32(3, base.seed);
  bytes[7] = index;
  bytes[8] = code;
  bytes[9] = slot;
  return newUuidV7(wallMs, bytes);
}

function makeStamper(base: Base, code: number, slot: number, future: boolean): Stamper {
  const shiftMs = future ? base.shiftMs : 0;
  let index = 0;
  const stamp = (author: Author, offsetMs: number, deps: readonly Op[] = []): Stamp => {
    index += 1;
    const wanted = START_WALL_MS + offsetMs + (author === "DS" ? shiftMs : 0);
    const at = deps.reduce((wall, dep) => Math.max(wall, wallOf(dep) + 1), wanted);
    return { at, device: DEVICE_OF[author], opId: scenarioId(at, base, code, slot, index) };
  };
  return Object.assign(stamp, { shiftMs });
}

export interface Family {
  readonly title: string; // the apply-rules situation verbatim, or the rule name
  readonly code: number; // unique per family: part of every id
}

/** A generator from `draw` (the family's own parameters) and `build` (a pure function of them). */
export function defineScenario<D>(
  family: Family,
  draw: fc.Arbitrary<D>,
  build: (drawn: D, stamp: Stamper) => Omit<Scenario, "row">,
): ScenarioGen {
  return (slot, future = true) =>
    fc.tuple(baseArb, draw).map(([base, drawn]) => ({
      row: family.title,
      ...build(drawn, makeStamper(base, family.code, slot, future)),
    }));
}
