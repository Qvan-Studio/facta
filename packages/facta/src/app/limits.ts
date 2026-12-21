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
