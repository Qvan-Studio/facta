import type {
  CursorPage,
  ExpiredComponentPage,
  MemoryReads,
  PruneCandidate,
  PruneCandidatePage,
  TrimCandidatePage,
  TrimCandidateRow,
} from "../../core/ports/index.ts";
import { CURSOR_PAGE_LIMIT, decodeCursor, encodeCursor, requireInRange, trimPage } from "./cursor.ts";
import type { SqliteDriver } from "./driver.ts";

interface ChainRow {
  readonly head_id: string;
  readonly pinned: number;
  readonly manual: number;
  readonly has_used_touch: number;
  readonly created_at: number;
  readonly last_surfaced_touch_at: number | null;
  readonly expired: number;
}

interface VersionRow {
  readonly id: string;
  readonly created_at: number;
  readonly trimmed_by: string | null;
  readonly status: string;
  readonly fork_demoted: number;
}

/** Keyset position: ids are never the empty string, so '' sorts before every id. */
function after(page: CursorPage): string {
  requireInRange("cursor page limit", page.limit, CURSOR_PAGE_LIMIT);
  return page.cursor === null ? "" : (decodeCursor(page.cursor, 1)[0] ?? "");
}

function toPruneCandidate(row: ChainRow): PruneCandidate {
  return {
    chainId: row.head_id,
    keeper: {
      pinned: row.pinned === 1,
      manual: row.manual === 1,
      hasUsedTouch: row.has_used_touch === 1,
      createdAt: row.created_at,
      lastSurfacedTouchAt: row.last_surfaced_touch_at,
    },
    expired: row.expired === 1,
  };
}

function toTrimRow(row: VersionRow): TrimCandidateRow {
  return {
    versionId: row.id,
    creatingOpId: row.id,
    isHead: false,
    createdAt: row.created_at,
    trimmed: row.trimmed_by !== null,
    forgotten: row.status === "forgotten",
    forkDemoted: row.fork_demoted === 1,
  };
}

function pruneCandidates(db: SqliteDriver, page: CursorPage): PruneCandidatePage {
  const rows = db
    .prepare(
      `SELECT head_id, pinned, manual, has_used_touch, created_at, last_surfaced_touch_at, expired
       FROM chains WHERE head_id > ? ORDER BY head_id LIMIT ?`,
    )
    .all<ChainRow>(after(page), page.limit + 1);
  const { items, hasMore } = trimPage(rows, page.limit);
  const last = items[items.length - 1];
  return { items: items.map(toPruneCandidate), cursor: hasMore && last !== undefined ? encodeCursor([last.head_id]) : null };
}

/** Eligibility (#11's isTrimEligible) is the caller's decision: nothing is filtered here. */
function trimCandidates(db: SqliteDriver, page: CursorPage): TrimCandidatePage {
  const rows = db
    .prepare(
      `SELECT id, created_at, trimmed_by, status, fork_demoted
       FROM memories WHERE head_id IS NOT id AND id > ? ORDER BY id LIMIT ?`,
    )
    .all<VersionRow>(after(page), page.limit + 1);
  const { items, hasMore } = trimPage(rows, page.limit);
  const last = items[items.length - 1];
  return { items: items.map(toTrimRow), cursor: hasMore && last !== undefined ? encodeCursor([last.id]) : null };
}

function expiredComponents(db: SqliteDriver, page: CursorPage): ExpiredComponentPage {
  const rows = db
    .prepare(
      `SELECT DISTINCT component_root AS id FROM chains
       WHERE expired = 1 AND component_root > ? ORDER BY component_root LIMIT ?`,
    )
    .all<{ id: string }>(after(page), page.limit + 1);
  const { items, hasMore } = trimPage(rows, page.limit);
  const last = items[items.length - 1];
  return { componentIds: items.map((row) => row.id), cursor: hasMore && last !== undefined ? encodeCursor([last.id]) : null };
}

type PruneReads = Pick<MemoryReads, "pruneCandidates" | "trimCandidates" | "expiredComponents">;

export function createPruneReads(db: SqliteDriver): PruneReads {
  return {
    pruneCandidates: async (page) => pruneCandidates(db, page),
    trimCandidates: async (page) => trimCandidates(db, page),
    expiredComponents: async (page) => expiredComponents(db, page),
  };
}
