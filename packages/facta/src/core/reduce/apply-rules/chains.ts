import type { MemoryId } from "../../op/ids.ts";
import type { ForkRecord } from "../state.ts";
import type { EdgeMap } from "./links.ts";
import type { CreatedVersions } from "./versions.ts";

export interface ChainShape {
  readonly headId: MemoryId;
  readonly versionIds: readonly MemoryId[]; // order-key asc
  readonly forks: readonly ForkRecord[];
}

export interface Chains {
  /** Order by the head's key asc. */
  readonly chains: readonly ChainShape[];
  readonly chainOf: ReadonlyMap<MemoryId, number>; // index into `chains`
  readonly successorOf: ReadonlyMap<MemoryId, MemoryId>; // absent for heads
  readonly forkDemoted: ReadonlySet<MemoryId>;
}

function undirected(ids: readonly MemoryId[], edges: EdgeMap): Map<MemoryId, MemoryId[]> {
  const adjacent = new Map<MemoryId, MemoryId[]>(ids.map((id) => [id, []]));
  for (const [from, outs] of edges) {
    for (const to of outs) {
      adjacent.get(from)?.push(to);
      adjacent.get(to)?.push(from);
    }
  }
  return adjacent;
}

/** Step 4. Weakly connected groups of non-forgotten versions, found by walking versions in key
 *  order, each group sorted by key. */
function connectedGroups(ids: readonly MemoryId[], edges: EdgeMap, rank: CreatedVersions["rank"]): MemoryId[][] {
  const adjacent = undirected(ids, edges);
  const seen = new Set<MemoryId>();
  const groups: MemoryId[][] = [];
  for (const id of ids) {
    if (seen.has(id)) continue;
    seen.add(id);
    const group = [id];
    for (let i = 0; i < group.length; i++) {
      for (const neighbour of adjacent.get(group[i]!) ?? []) {
        if (seen.has(neighbour)) continue;
        seen.add(neighbour);
        group.push(neighbour);
      }
    }
    groups.push(group.sort((a, b) => rank.get(a)! - rank.get(b)!));
  }
  return groups;
}

const highest = (ids: readonly MemoryId[], rank: CreatedVersions["rank"]): MemoryId =>
  ids.reduce((best, id) => (rank.get(id)! > rank.get(best)! ? id : best));

/** Steps 4 and 5. Head = the highest-key sink of a chain; every other sink is a demoted fork
 *  successor whose successor is the head; a non-sink's successor is its highest-key out-edge. */
export function buildChains(live: readonly MemoryId[], edges: EdgeMap, versions: CreatedVersions): Chains {
  const { rank } = versions;
  const successorOf = new Map<MemoryId, MemoryId>();
  const forkDemoted = new Set<MemoryId>();
  const shapes: ChainShape[] = [];
  for (const group of connectedGroups(live, edges, rank)) {
    const sinks = group.filter((id) => (edges.get(id)?.size ?? 0) === 0);
    const headId = highest(sinks, rank);
    const forks: ForkRecord[] = [];
    for (const id of group) {
      const outs = [...(edges.get(id) ?? [])];
      if (outs.length > 0) successorOf.set(id, highest(outs, rank));
      else if (id !== headId) {
        successorOf.set(id, headId);
        forkDemoted.add(id);
        forks.push({ winnerId: headId, demotedId: id });
      }
    }
    shapes.push({ headId, versionIds: group, forks });
  }
  shapes.sort((a, b) => rank.get(a.headId)! - rank.get(b.headId)!);
  const chainOf = new Map<MemoryId, number>();
  shapes.forEach((shape, i) => shape.versionIds.forEach((id) => chainOf.set(id, i)));
  return { chains: shapes, chainOf, successorOf, forkDemoted };
}
