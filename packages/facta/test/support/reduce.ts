import { sortByOrderKey } from "../../src/core/op/order.ts";
import type { MemoryId } from "../../src/core/op/ids.ts";
import type { Op } from "../../src/core/op/types.ts";
import { reduceComponent } from "../../src/core/reduce/index.ts";
import type { ChainState, ComponentState, VersionState } from "../../src/core/reduce/index.ts";
import { testDeviceId } from "./ops.ts";

export const devA = testDeviceId("dev-a");
export const devB = testDeviceId("dev-b");

/** Both assignments of two devices to a (lower key, higher key) pair of ops that share an hlc. */
export const KEY_ORDERS: readonly (readonly [lo: string, hi: string])[] = [
  [devA, devB],
  [devB, devA],
];

/** Sorts by order key, then reduces: how a store would call the reducer. */
export function reduceAll(...ops: readonly Op[]): ComponentState {
  return reduceComponent(sortByOrderKey(ops));
}

export function versionOf(state: ComponentState, id: MemoryId): VersionState {
  const found = state.versions.find((v) => v.id === id);
  if (found === undefined) throw new Error(`no version ${id} in the state`);
  return found;
}

export function onlyChain(state: ComponentState): ChainState {
  const [chain, ...rest] = state.chains;
  if (chain === undefined || rest.length > 0) throw new Error(`expected exactly one chain, got ${state.chains.length}`);
  return chain;
}

/** The parts of a state that do not depend on which ops were ignored or how many were reduced. */
export function withoutOpBookkeeping(state: ComponentState): Omit<ComponentState, "ignored" | "opIds"> {
  const { ignored: _ignored, opIds: _opIds, ...rest } = state;
  return rest;
}
