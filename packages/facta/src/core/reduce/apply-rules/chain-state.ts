import { decodeHlc } from "../../hlc.ts";
import type { MemoryId } from "../../op/ids.ts";
import type { Op } from "../../op/types.ts";
import type { ChainState } from "../state.ts";
import type { ChainShape, Chains } from "./chains.ts";
import type { LinkResult } from "./links.ts";
import type { TargetedOps } from "./targets.ts";
import type { CreatedVersions } from "./versions.ts";

const wallMs = (op: Op): number => decodeHlc(op.hlc).wallMs;

/** A loop, not Math.max(...xs): spreading a long array overflows the argument limit. */
const maxOf = (xs: readonly number[]): number => xs.reduce((a, b) => (b > a ? b : a), -Infinity);

/** Ops of the op list whose chain (via `chainOf`) is `index`, in key order. */
function opsInChain(ops: readonly Op[], chainOf: ReadonlyMap<MemoryId, number>, index: number, idOf: (op: Op) => MemoryId): Op[] {
  return ops.filter((op) => chainOf.get(idOf(op)) === index);
}

const chainIdOf = (op: Op): MemoryId => {
  const s = op.structure;
  return s.type === "pin/v1" || s.type === "touch/v1" || s.type === "expire/v1" ? s.chain : "";
};

/** Steps 6, 7 to 10 for one chain. Pin = the highest-key Pin. Manual = any version is manual.
 *  Expire qualifies when no chain op other than Expire and Trim has wallMs >= its cutoff; the
 *  chain ops are the versions' creating ops, applied Supersedes and valid Pins and Touches. An
 *  ignored op never counts: the state must equal the state without it. */
function chainState(
  shape: ChainShape,
  index: number,
  versions: CreatedVersions,
  chains: Chains,
  targeted: TargetedOps,
  links: LinkResult,
): ChainState {
  const members = shape.versionIds.map((id) => versions.byId.get(id)!);
  const pins = opsInChain(targeted.pins, chains.chainOf, index, chainIdOf);
  const touches = opsInChain(targeted.touches, chains.chainOf, index, chainIdOf);
  const expires = opsInChain(targeted.expires, chains.chainOf, index, chainIdOf);
  const supersedes = links.applied.filter((op) => op.structure.type === "supersede/v1" && chains.chainOf.get(op.structure.old) === index);

  const lastPin = pins.at(-1);
  const pinned = lastPin?.structure.type === "pin/v1" && lastPin.structure.value;
  const manual = members.some((m) => m.structure.source === "manual");
  const head = versions.byId.get(shape.headId)!;

  const chainOps = [...members, ...supersedes, ...pins, ...touches];
  const latestWall = maxOf(chainOps.map(wallMs));
  const qualifying = expires.find((e) => e.structure.type === "expire/v1" && e.structure.cutoff > latestWall);
  const expired = !pinned && !manual && qualifying !== undefined;

  const surfaced = touches.filter((t) => t.structure.type === "touch/v1" && t.structure.kind === "surfaced").map(wallMs);
  return {
    headId: shape.headId,
    versionIds: shape.versionIds,
    pinned,
    pinOpId: lastPin?.opId ?? null,
    manual,
    createdAt: head.structure.createdAt,
    touches: {
      used: touches.some((t) => t.structure.type === "touch/v1" && t.structure.kind === "used"),
      lastSurfacedAt: surfaced.length === 0 ? null : maxOf(surfaced),
    },
    expired,
    expireOpId: expired ? qualifying.opId : null,
    forks: shape.forks,
  };
}

export function buildChainStates(
  versions: CreatedVersions,
  chains: Chains,
  targeted: TargetedOps,
  links: LinkResult,
): ChainState[] {
  return chains.chains.map((shape, i) => chainState(shape, i, versions, chains, targeted, links));
}
