/*
 * The shapes the viewer's API answers with. Plain types only: the server builds them and the
 * browser code imports them with `import type`.
 */

export interface MemoryListItem {
  readonly id: string;
  readonly scope: string;
  readonly kind: string;
  /** The first 280 characters of the head's text. */
  readonly preview: string;
  readonly pinned: boolean;
  readonly source: "manual" | "agent" | "extracted";
  /**
   * ISO 8601. In a list, when the current version was written (the original time for imports): a
   * list reads no chains. In `MemoryDetail`, when the oldest version was: when it was first learned.
   */
  readonly createdAt: string;
  /** When its op was stamped, ISO 8601. */
  readonly updatedAt: string;
}

export interface MemoryDetail extends MemoryListItem {
  readonly text: string;
  readonly tags: readonly string[];
  readonly versionCount: number;
}

/** Mirrors the socket's history version (`HistoryVersionSchema`). */
export interface VersionEntry {
  readonly versionId: string;
  readonly opType: string;
  readonly at: string;
  readonly deviceId: string;
  readonly agent: string | null;
  readonly sessionId: string | null;
  /** Null when the content was removed. */
  readonly text: string | null;
  readonly state: "head" | "superseded" | "forgotten" | "trimmed" | "expired";
}

export interface BlameEntry {
  readonly opId: string;
  readonly opType: string;
  readonly at: string;
  readonly hlc: string;
  readonly deviceId: string;
  readonly isThisDevice: boolean;
  readonly agent: string | null;
  readonly sessionId: string | null;
  readonly targetVersionId: string | null;
  readonly contentRemoved: boolean;
}

export interface ScopeEntry {
  readonly scope: string;
  readonly count: number;
}

export interface SessionResponse {
  readonly csrfToken: string;
}

export interface ScopesResponse {
  readonly scopes: readonly ScopeEntry[];
}

export interface MemoryListResponse {
  readonly items: readonly MemoryListItem[];
  readonly nextCursor: string | null;
}

export interface SearchResponse {
  readonly items: readonly MemoryListItem[];
}

export interface HistoryResponse {
  readonly versions: readonly VersionEntry[];
}

export interface BlameResponse {
  readonly ops: readonly BlameEntry[];
}

export interface ErrorResponse {
  readonly error: { readonly code: string; readonly message: string };
}
