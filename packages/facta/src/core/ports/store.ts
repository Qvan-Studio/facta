import type { HlcString } from "../hlc.ts";
import type { DeviceId, MemoryId, OpId } from "../op/ids.ts";
import type { Frontier, HistoryRetention, MemoryKind, MemoryScope, Op, OpType } from "../op/types.ts";
import type { ComponentState, VersionState } from "../reduce/state.ts";
import type { SyncStateReads, SyncStateTxReads, SyncStateWrites } from "./store-sync.ts";

/*
 * The Store port: one interface for ops, memories, usage, settings and the embed queue, because
 * they share one database (docs/design.md, "Layers and boundaries"). Types only.
 */

export interface Store {
  /**
   * The only way to write ops and memories. `fn` and every `tx.*` method are SYNCHRONOUS: `fn`
   * may only call `tx` methods and pure functions, and must not await, call the embedder or the
   * network (docs/design.md, "Recall": a transaction never waits on the model). `transact`
   * itself is async so an adapter can serialize writers (the SQLite adapter uses a mutex).
   * Returning a thenable from `fn` rejects with TypeError and writes nothing. If `fn` throws,
   * nothing is written and the returned promise rejects with that error. A `transact` called
   * from inside `fn` rejects. `tx` is only valid while `fn` runs.
   */
  transact<T>(fn: (tx: StoreTx) => T): Promise<T>;
  readonly ops: OpReads;
  readonly memories: MemoryReads;
  readonly usage: UsageStore; // device-local, written outside transact, best effort
  readonly settings: SettingsReads;
  readonly vectors: VectorStore; // embed queue, written outside transact
  readonly sync: SyncStateReads; // envelopes, push states, held and rejected ops
  close(): Promise<void>;
}

export interface StoreTx {
  readonly ops: {
    /** Insert-or-ignore on opId (docs/design.md, "Op model"). */
    append(op: Op): "inserted" | "duplicate";
    /** Every op of `op`'s component (closure over #7's opRefs), order-key ascending, `op`
     *  included. [] for a group op. `op` must already be appended. */
    component(op: Op): Op[];
    /** `OpReads.forComponent` inside the transaction. */
    forComponent(id: MemoryId): Op[];
    /** Drop the content part (Forget, Trim, Expire+90d), its sealed copy in the sync envelope
     *  included. Idempotent; unknown opId is a no-op.
     *  Structure and op metadata are kept forever. */
    dropBody(opId: OpId): void;
    /** Store the content part of an op that was appended without one (a snapshot's non-head,
     *  #35). False, and nothing written, when the op is unknown, has content, or `dropBody` ran. */
    restoreBody(op: Op): boolean;
    /** Removes group ops the relay does not have, sealed or not, with their envelope and push state:
     *  for a joiner giving up its own unregistered group (#36), and for a trust op the relay will
     *  never take (#37). Unknown ids are no-ops; throws for an op whose headers were pushed or that
     *  is in conflict, and for one that is not a group op. */
    discardUnpushed(opIds: readonly OpId[]): void;
  };
  readonly memories: {
    /** Replace every materialized row of the component with `state`. */
    replaceComponent(state: ComponentState): void;
  };
  readonly sync: SyncStateWrites & SyncStateTxReads;
}

// ---- Store.ops (reads) ----
/** The local, blame-level op header: who, when, what type, which memories. (The signed wire
 *  header is #28's OpHeader, stored by #32's sync sub-port.) */
export interface OpLogHeader {
  readonly opId: OpId;
  readonly hlc: HlcString;
  readonly deviceId: DeviceId; // author
  readonly signerKey: DeviceId | null; // Op.signerKey when present
  readonly type: OpType;
  readonly refs: readonly MemoryId[]; // #7's opRefs(op)
  readonly contentDropped: boolean; // dropBody ran, or a memory op was stored with content null
  readonly bodyDropped: boolean; // dropBody ran: the content went on purpose and never comes back
}
export interface OpPage {
  readonly ops: readonly Op[];
  readonly more: boolean;
}
export interface OpReads {
  /** Ops with no frontier entry for their device or with hlc > frontier[deviceId];
   *  order-key ascending; 1 <= limit <= 1000. */
  since(frontier: Frontier, limit: number): Promise<OpPage>;
  /** Max HLC per device over all stored ops; {} when empty. */
  frontier(): Promise<Frontier>;
  header(opId: OpId): Promise<OpLogHeader | null>;
  /** Every op of the component containing memory `id`, order-key ascending, read outside any
   *  transaction (blame, #25). [] for an unknown id. */
  forComponent(id: MemoryId): Promise<readonly Op[]>;
  /** Every group op (GroupSetting, DeviceAdd, DeviceRemove, KeyEpoch, RecoveryRotate),
   *  order-key ascending, for #8's reduceGroup (sync, devices). */
  groupOps(): Promise<readonly Op[]>;
}

// ---- Store.settings (reads) ----
export interface SettingsReads {
  /** Value of the highest-key GroupSetting{history}; null when none exists. Callers treat null
   *  as DEFAULT_HISTORY_RETENTION ('keep', #6). Same rule as #8's reduceGroup. */
  historyRetention(): Promise<HistoryRetention | null>;
}

// ---- Store.memories (reads) ----
/** One materialized version row. */
export interface MemoryRecord extends VersionState {
  readonly componentId: MemoryId; // ComponentState.componentId; usage key
  readonly pinned: boolean; // its chain's pin; false when forgotten
}
export type HeadStatus = "live" | "expired";
export interface HeadFilter {
  readonly scopes?: readonly MemoryScope[]; // omitted = every scope
  readonly statuses?: readonly HeadStatus[]; // omitted = ['live']
  readonly kinds?: readonly MemoryKind[];
  readonly pinned?: boolean;
}
export interface PageRequest {
  readonly limit: number; // 1..200
  readonly cursor?: string; // opaque, from a previous Page.nextCursor
}
export interface Page<T> {
  readonly items: readonly T[];
  readonly nextCursor: string | null;
}
export interface CursorPage {
  readonly cursor: string | null; // opaque, from a previous result; null for the first page
  readonly limit: number; // 1..500
}
export interface ScopeCount {
  readonly scope: MemoryScope;
  readonly live: number;
  readonly expired: number;
}
export interface VectorQuery {
  readonly vector: Float32Array;
  readonly fingerprint: string;
}
export interface VectorHit {
  readonly id: MemoryId;
  readonly similarity: number; // cosine
}
export interface HybridQuery {
  readonly text: string; // plain words; never interpreted as query syntax
  readonly vector: VectorQuery | null; // null = keyword only (vector not ready yet)
  readonly scopes: readonly MemoryScope[];
  readonly k: number; // max hits per list (text, vector), 1..200
}
/** What the store knows about a candidate (docs/design.md, "Layers and boundaries"). */
export interface StoreCandidate {
  readonly id: MemoryId;
  readonly scope: MemoryScope;
  readonly pinned: boolean;
  readonly createdAt: number;
  readonly vectorRank: number | null; // 1-based; null = not in the vector top k
  readonly vectorSimilarity: number | null; // null = no vector with this fingerprint
  readonly textRank: number | null; // 1-based; null = no keyword hit in the top k
}
/** Structurally equal to #11's KeeperInput; values come from #7's ChainState. */
export interface ChainKeeperFacts {
  readonly pinned: boolean;
  readonly manual: boolean; // ChainState.manual
  readonly hasUsedTouch: boolean; // ChainState.touches.used
  readonly createdAt: number; // ChainState.createdAt (the head's)
  readonly lastSurfacedTouchAt: number | null; // ChainState.touches.lastSurfacedAt (synced, any device)
}
export interface PruneCandidate {
  readonly chainId: MemoryId; // the chain's head id
  readonly keeper: ChainKeeperFacts;
  readonly expired: boolean;
}
/** Structurally equal to #11's TrimCandidate; values come from #7's VersionState. */
export interface TrimFacts {
  readonly isHead: boolean;
  readonly createdAt: number;
  readonly trimmed: boolean; // trimmedBy !== null
  readonly forgotten: boolean; // status === 'forgotten'
  readonly forkDemoted: boolean;
}
export type TrimCandidateRow = { readonly versionId: MemoryId; readonly creatingOpId: OpId } & TrimFacts;
export interface PruneCandidatePage {
  readonly items: readonly PruneCandidate[];
  readonly cursor: string | null;
}
export interface TrimCandidatePage {
  readonly items: readonly TrimCandidateRow[];
  readonly cursor: string | null;
}
export interface ExpiredComponentPage {
  readonly componentIds: readonly MemoryId[];
  readonly cursor: string | null;
}
export interface MemoryReads {
  get(id: MemoryId): Promise<MemoryRecord | null>;
  /** Heads that hold content, newest first by order key; `nextCursor` is null on the last page. */
  heads(filter: HeadFilter, page: PageRequest): Promise<Page<MemoryRecord>>;
  scopeCounts(): Promise<readonly ScopeCount[]>;
  nearestInScope(scope: MemoryScope, query: VectorQuery, k: number): Promise<readonly VectorHit[]>;
  hybridSearch(query: HybridQuery): Promise<readonly StoreCandidate[]>;
  nearest(query: VectorQuery, scopes: readonly MemoryScope[], k: number): Promise<readonly VectorHit[]>;
  contextCandidates(scopes: readonly MemoryScope[], limit: number): Promise<readonly MemoryRecord[]>;
  chain(id: MemoryId): Promise<readonly MemoryRecord[]>;
  /** Ids of the live heads without content whose op never had it: not one `dropBody` ran on.
   *  Ascending (#35). */
  unfetchedHeads(): Promise<readonly MemoryId[]>;
  /** Every chain (live or expired head), keyset-paged by chainId ascending (prune, #14). */
  pruneCandidates(page: CursorPage): Promise<PruneCandidatePage>;
  /** Every non-head version, keyset-paged by versionId ascending. Eligibility (#11's
   *  isTrimEligible) is decided by the caller, never filtered here. */
  trimCandidates(page: CursorPage): Promise<TrimCandidatePage>;
  /** Components with an expired chain, keyset-paged by componentId ascending (retention, #34). */
  expiredComponents(page: CursorPage): Promise<ExpiredComponentPage>;
}

// ---- Store.usage ----
/** Device-local. Field names equal #11's UsageStats. */
export interface UsageStats {
  readonly useCount: number;
  readonly lastUsedAt: number | null;
  readonly lastSurfacedAt: number | null; // last hook display on this device
  readonly lastSurfacedTouchAt: number | null; // last Touch{surfaced} THIS device emitted (30-day rate limit)
}
export interface UsageStore {
  /** Hook display. lastSurfacedAt = max(existing, at). Never changes recency. */
  markSurfaced(ids: readonly MemoryId[], at: number): Promise<void>;
  /** After emitting Touch{surfaced}. lastSurfacedTouchAt = max(existing, at). */
  markSurfacedTouch(ids: readonly MemoryId[], at: number): Promise<void>;
  /** Explicit recall. useCount += 1 and lastUsedAt = max(existing, at), once per component per call. */
  recordUsage(ids: readonly MemoryId[], at: number): Promise<void>;
  /** Keyed by the ids passed in; unknown ids are absent; never-used known ids give zeros/nulls. */
  usage(ids: readonly MemoryId[]): Promise<ReadonlyMap<MemoryId, UsageStats>>;
}

// ---- Store.vectors (embed queue) ----
export interface EmbedJob {
  readonly id: MemoryId;
  readonly text: string;
}
export interface VectorStore {
  /** Searchable versions whose vector is missing or has another fingerprint, order-key asc. */
  pending(fingerprint: string, limit: number): Promise<readonly EmbedJob[]>;
  /** Upsert (one vector per version and fingerprint: vectors under an older fingerprint stay
   *  until the active one's backlog drains). 'skipped' when the version is unknown, forgotten, no
   *  longer live or its content is gone: safe against a re-reduce that ran after the job was read. */
  set(versionId: MemoryId, fingerprint: string, vector: Float32Array): Promise<"stored" | "skipped">;
  /** Count of pending(fingerprint): `facta status` shows "indexing N". */
  backlog(fingerprint: string): Promise<number>;
}
