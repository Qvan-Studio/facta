import type { Migration } from "../migrate.ts";

/**
 * The complete first schema: op log, materialized memories, keyword index, usage, vector
 * registry. Timestamps are integer milliseconds since the Unix epoch (UTC). The op-log tables
 * are used from #15; the memory, index, usage and vector tables are used from #16. Pending
 * (held) ops are not here: #32 adds their table with its own migration.
 */
const SCHEMA = `
CREATE TABLE meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
) STRICT;

-- Op log (unsealed Op: opId, hlc, deviceId, structure, content). Ops are stored unsealed and
-- unsigned until sync seals them at first push (#32 adds the envelope tables).
CREATE TABLE ops (
  seq          INTEGER PRIMARY KEY,          -- local insertion order only; never used for semantics
  op_id        TEXT    NOT NULL UNIQUE,      -- UUIDv7
  hlc          TEXT    NOT NULL,             -- fixed-width HLC string: string order = HLC order
  device_id    TEXT    NOT NULL,             -- author (43-char base64url Ed25519 public key)
  signer_key   TEXT,                         -- Op.signerKey (trust ops signed by another device), else NULL
  op_type      TEXT    NOT NULL,             -- structure.type, local index only
  is_group     INTEGER NOT NULL CHECK (is_group IN (0, 1)),   -- isGroupOp(op)
  structure    TEXT    NOT NULL,             -- JSON of the structure part (kept forever)
  content      TEXT,                         -- JSON of the content part; NULL if none or dropped
  body_dropped INTEGER NOT NULL DEFAULT 0 CHECK (body_dropped IN (0, 1)),
  received_at  INTEGER NOT NULL,
  CHECK (body_dropped = 0 OR content IS NULL)
) STRICT;
CREATE INDEX ops_order      ON ops (hlc, device_id, op_id);
CREATE INDEX ops_device_hlc ON ops (device_id, hlc);
CREATE INDEX ops_type       ON ops (op_type);
CREATE INDEX ops_group      ON ops (hlc, device_id, op_id) WHERE is_group = 1;

-- Memory ids each op names (opRefs). Drives component reads.
CREATE TABLE op_targets (
  memory_id TEXT NOT NULL,
  op_id     TEXT NOT NULL REFERENCES ops (op_id) ON DELETE CASCADE,
  PRIMARY KEY (memory_id, op_id)
) STRICT, WITHOUT ROWID;
CREATE INDEX op_targets_op ON op_targets (op_id);

-- One row per VersionState of a reduced component, plus componentId and pinned (MemoryRecord).
CREATE TABLE memories (
  seq            INTEGER PRIMARY KEY,        -- rowid shared with memories_fts and the vec_* tables
  id             TEXT    NOT NULL UNIQUE REFERENCES ops (op_id), -- MemoryId = creating op's id
  component_root TEXT    NOT NULL,           -- ComponentState.componentId
  head_id        TEXT,
  prev_id        TEXT,
  successor_id   TEXT,
  hlc            TEXT    NOT NULL,           -- creating op's HLC (order key part)
  device_id      TEXT    NOT NULL,           -- creating op's author (blame)
  created_at     INTEGER NOT NULL,
  source         TEXT    NOT NULL CHECK (source IN ('manual', 'agent', 'extracted')),
  status         TEXT    NOT NULL CHECK (status IN ('live', 'superseded', 'forgotten', 'expired')),
  pinned         INTEGER NOT NULL DEFAULT 0 CHECK (pinned IN (0, 1)),
  fork_demoted   INTEGER NOT NULL DEFAULT 0 CHECK (fork_demoted IN (0, 1)),
  trimmed_by     TEXT,
  forgotten_by   TEXT,
  scope          TEXT,                       -- content part: all of scope/kind/tags/text NULL when content is null
  kind           TEXT,
  tags           TEXT,                       -- JSON array of strings
  text           TEXT,
  origin         TEXT,                       -- JSON {agent?, sessionId?} or NULL
  CHECK ((text IS NULL) = (scope IS NULL) AND (text IS NULL) = (kind IS NULL) AND (text IS NULL) = (tags IS NULL)),
  CHECK (text IS NOT NULL OR origin IS NULL)
) STRICT;
CREATE INDEX memories_component  ON memories (component_root);
CREATE INDEX memories_order      ON memories (hlc, device_id, id);
CREATE INDEX memories_searchable ON memories (scope, pinned) WHERE status = 'live' AND text IS NOT NULL;

-- One row per ChainState (keeper inputs for prune).
CREATE TABLE chains (
  head_id                TEXT    PRIMARY KEY,
  component_root         TEXT    NOT NULL,
  pinned                 INTEGER NOT NULL CHECK (pinned IN (0, 1)),
  pin_op_id              TEXT,
  manual                 INTEGER NOT NULL CHECK (manual IN (0, 1)),
  created_at             INTEGER NOT NULL,   -- head version's createdAt
  has_used_touch         INTEGER NOT NULL CHECK (has_used_touch IN (0, 1)),
  last_surfaced_touch_at INTEGER,            -- synced Touch{surfaced}, any device
  expired                INTEGER NOT NULL CHECK (expired IN (0, 1)),
  expire_op_id           TEXT
) STRICT, WITHOUT ROWID;
CREATE INDEX chains_component ON chains (component_root);

-- Keyword index over SEARCHABLE versions only (status 'live' and content present).
-- External content with triggers and secure-delete, not contentless: a contentless table cannot
-- use secure-delete, and Forget must remove the text from index segments.
CREATE VIRTUAL TABLE memories_fts USING fts5(
  text, tags,
  content = 'memories', content_rowid = 'seq',
  tokenize = 'porter unicode61 remove_diacritics 2'
);
INSERT INTO memories_fts (memories_fts, rank) VALUES ('secure-delete', 1);

CREATE TRIGGER memories_fts_ai AFTER INSERT ON memories
WHEN new.status = 'live' AND new.text IS NOT NULL BEGIN
  INSERT INTO memories_fts (rowid, text, tags) VALUES (new.seq, new.text, new.tags);
END;
CREATE TRIGGER memories_fts_ad AFTER DELETE ON memories
WHEN old.status = 'live' AND old.text IS NOT NULL BEGIN
  INSERT INTO memories_fts (memories_fts, rowid, text, tags) VALUES ('delete', old.seq, old.text, old.tags);
END;
CREATE TRIGGER memories_fts_au AFTER UPDATE OF status, text, tags ON memories BEGIN
  INSERT INTO memories_fts (memories_fts, rowid, text, tags)
    SELECT 'delete', old.seq, old.text, old.tags WHERE old.status = 'live' AND old.text IS NOT NULL;
  INSERT INTO memories_fts (rowid, text, tags)
    SELECT new.seq, new.text, new.tags WHERE new.status = 'live' AND new.text IS NOT NULL;
END;

-- Scope name -> small integer, used as a vec0 metadata column.
CREATE TABLE scopes (
  scope_id INTEGER PRIMARY KEY,
  name     TEXT NOT NULL UNIQUE
) STRICT;

-- Device-local usage, keyed by component root so a remote Revise or Supersede keeps it.
CREATE TABLE usage (
  component_root         TEXT PRIMARY KEY,
  use_count              INTEGER NOT NULL DEFAULT 0,
  last_used_at           INTEGER,
  last_surfaced_at       INTEGER,
  last_surfaced_touch_at INTEGER             -- when THIS device last emitted Touch{surfaced}
) STRICT, WITHOUT ROWID;

-- One vec0 table per embedding fingerprint; the vec0 table itself is created by #16 on first use.
CREATE TABLE vec_indexes (
  fingerprint TEXT    PRIMARY KEY,
  table_name  TEXT    NOT NULL UNIQUE,         -- 'vec_' || first 16 hex chars of sha256(fingerprint)
  dimensions  INTEGER NOT NULL,
  created_at  INTEGER NOT NULL
) STRICT;

-- Which versions have a vector for which fingerprint. The embed queue (vectors.pending) is
-- "searchable versions with no row here for the fingerprint".
CREATE TABLE vector_rows (
  fingerprint TEXT    NOT NULL REFERENCES vec_indexes (fingerprint) ON DELETE CASCADE,
  memory_seq  INTEGER NOT NULL REFERENCES memories (seq) ON DELETE CASCADE,
  PRIMARY KEY (fingerprint, memory_seq)
) STRICT, WITHOUT ROWID;
CREATE INDEX vector_rows_seq ON vector_rows (memory_seq);
`;

export const initial: Migration = {
  version: 1,
  name: "initial",
  up: (db) => db.exec(SCHEMA),
};
