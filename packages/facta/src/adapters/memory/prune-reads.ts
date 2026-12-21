import type { MemoryReads, PruneCandidate, TrimCandidateRow } from "../../core/ports/index.ts";
import { CURSOR_PAGE_LIMIT, keysetPage, requireInRange } from "./cursor.ts";
import { attempt, isHeadRow, type Tables } from "./tables.ts";

function pruneItems(t: Tables): PruneCandidate[] {
  return [...t.chains.values()].map(({ chain }) => ({
    chainId: chain.headId,
    keeper: {
      pinned: chain.pinned,
      manual: chain.manual,
      hasUsedTouch: chain.touches.used,
      createdAt: chain.createdAt,
      lastSurfacedTouchAt: chain.touches.lastSurfacedAt,
    },
    expired: chain.expired,
  }));
}

function trimItems(t: Tables): TrimCandidateRow[] {
  return [...t.rows.values()]
    .filter((row) => !isHeadRow(row))
    .map((row) => ({
      versionId: row.id,
      creatingOpId: row.id,
      isHead: false,
      createdAt: row.createdAt,
      trimmed: row.trimmedBy !== null,
      forgotten: row.status === "forgotten",
      forkDemoted: row.forkDemoted,
    }));
}

export function createPruneReads(read: () => Tables): Pick<MemoryReads, "pruneCandidates" | "trimCandidates"> {
  return {
    pruneCandidates: (page) =>
      attempt(() => {
        requireInRange("pruneCandidates limit", page.limit, CURSOR_PAGE_LIMIT);
        return keysetPage(pruneItems(read()), (item) => item.chainId, page.cursor, page.limit);
      }),
    trimCandidates: (page) =>
      attempt(() => {
        requireInRange("trimCandidates limit", page.limit, CURSOR_PAGE_LIMIT);
        return keysetPage(trimItems(read()), (item) => item.versionId, page.cursor, page.limit);
      }),
  };
}
