import type { MemoryId, OpId } from "../../core/op/ids.ts";
import type { Op } from "../../core/op/types.ts";
import type {
  ContentGoneEntry,
  Envelope,
  IgnoredAfterResync,
  MemoryRecord,
  PendingEntry,
  PushState,
  RejectedEntry,
  UsageStats,
} from "../../core/ports/index.ts";
import type { ChainState } from "../../core/reduce/index.ts";

/*
 * The adapter's whole state. A `Tables` value that has been committed is never edited again:
 * `transact` and the usage/vector writers work on a private copy (`copyTables`) and swap it in,
 * so a reader never sees a half-applied write. Stored values (ops, rows, vectors) are immutable
 * and shared between copies; only the containers are copied.
 */

export interface StoredOp {
  readonly op: Op;
  /** Without content, whether it was dropped or never had. */
  readonly contentDropped: boolean;
  /** `dropBody` ran: the content never comes back. */
  readonly dropped?: boolean;
}
export interface ChainRow {
  readonly componentId: MemoryId;
  readonly chain: ChainState;
}
export interface StoredVector {
  readonly fingerprint: string;
  readonly vector: Float32Array;
}

/** Vectors of different fingerprints live side by side until the store retires the old one. */
export function vectorKey(fingerprint: string, versionId: MemoryId): string {
  return `${fingerprint}\u0000${versionId}`;
}

/** Removes every vector of the version, whatever its fingerprint. */
export function dropVectors(t: Tables, versionId: MemoryId): void {
  for (const [key, stored] of t.vectors) if (key === vectorKey(stored.fingerprint, versionId)) t.vectors.delete(key);
}

export interface SyncTables {
  readonly envelopes: Map<OpId, Envelope>;
  readonly pushStates: Map<OpId, PushState>;
  readonly pending: Map<OpId, PendingEntry>;
  readonly rejected: Map<OpId, RejectedEntry>;
  readonly frontier: Map<string, string>; // deviceId -> hlc
  readonly values: Map<string, string>;
  /** keyed by the deleted op, in the order queued */
  readonly relayDeletes: Map<OpId, { readonly reasonOpId: OpId; readonly sent: boolean }>;
  readonly contentGone: Map<OpId, ContentGoneEntry>;
  readonly ignored: Map<OpId, IgnoredAfterResync>;
}

export interface Tables {
  readonly ops: Map<OpId, StoredOp>;
  /** memory id -> ids of the component ops that name it (index for component/forComponent) */
  readonly refs: Map<MemoryId, Set<OpId>>;
  readonly rows: Map<MemoryId, MemoryRecord>;
  /** keyed by the chain's head id */
  readonly chains: Map<MemoryId, ChainRow>;
  /** keyed by vectorKey(fingerprint, versionId): one vector per version and fingerprint */
  readonly vectors: Map<string, StoredVector>;
  /** keyed by componentId */
  readonly usage: Map<MemoryId, UsageStats>;
  readonly sync: SyncTables;
}

export function emptyTables(): Tables {
  return {
    ops: new Map(),
    refs: new Map(),
    rows: new Map(),
    chains: new Map(),
    vectors: new Map(),
    usage: new Map(),
    sync: {
      envelopes: new Map(),
      pushStates: new Map(),
      pending: new Map(),
      rejected: new Map(),
      frontier: new Map(),
      values: new Map(),
      relayDeletes: new Map(),
      contentGone: new Map(),
      ignored: new Map(),
    },
  };
}

export function copyTables(from: Tables): Tables {
  return {
    ops: new Map(from.ops),
    refs: new Map([...from.refs].map(([id, ops]) => [id, new Set(ops)])),
    rows: new Map(from.rows),
    chains: new Map(from.chains),
    vectors: new Map(from.vectors),
    usage: new Map(from.usage),
    sync: {
      envelopes: new Map(from.sync.envelopes),
      pushStates: new Map(from.sync.pushStates),
      pending: new Map(from.sync.pending),
      rejected: new Map(from.sync.rejected),
      frontier: new Map(from.sync.frontier),
      values: new Map(from.sync.values),
      relayDeletes: new Map(from.sync.relayDeletes),
      contentGone: new Map(from.sync.contentGone),
      ignored: new Map(from.sync.ignored),
    },
  };
}

/** Searchable = a live version whose content part is held. */
export function isSearchable(row: MemoryRecord): boolean {
  return row.status === "live" && row.content !== null;
}

export function isHeadRow(row: MemoryRecord): boolean {
  return row.headId === row.id;
}

/** Runs a synchronous read and turns a throw into a rejected promise, like an async method. */
export function attempt<T>(fn: () => T): Promise<T> {
  try {
    return Promise.resolve(fn());
  } catch (error) {
    return Promise.reject(error);
  }
}
