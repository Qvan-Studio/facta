/** UTF-16 code units, #6's content limit. Checked AFTER redaction: a marker can be longer than the secret it replaces. */
export const MAX_MEMORY_TEXT_UNITS = 4096;
/** Bound on text before redaction, so the redactor never scans unbounded input. Not a design limit. */
export const MAX_RAW_TEXT_UNITS = 65_536;
export const MAX_INPUT_TAGS = 256; // before normalizeTags keeps 16
export const MAX_INPUT_TAG_CHARS = 200;
export const DEFAULT_MEMORY_KIND = "fact" as const;
export const DEDUP_NEIGHBOURS = 5;
export const EMBED_BATCH = 16;
export const DEFAULT_EMBED_PENDING = 256;
export const MAX_EMBED_PENDING = 10_000;
export const EXPORT_PAGE = 200; // the store's max page
export const HISTORY_MAX_VERSIONS = 4096; // #6's Forget.versions limit
export const RECALL_DEFAULT_LIMIT = 5;
export const RECALL_MAX_LIMIT = 50;
export const RECALL_CANDIDATE_POOL = 50; // hits per list (text, vector) asked of hybridSearch
export const RECALL_MAX_SCOPES = 1_000; // bound on an explicit `scopes` list (the viewer names them all); not a design limit
export const CONTEXT_CANDIDATE_LIMIT = 40;
export const MAX_PROMPT_UNITS = 8_000; // UTF-16 units of a prompt given to per-prompt recall
export const PROMPT_CONTEXT_MAX_CHARS = 3_000;
export const PRUNE_MAX_OPS_PER_RUN = 500;
export const PRUNE_PAGE = 200; // the store's page size for pruneCandidates / trimCandidates (max 500)
