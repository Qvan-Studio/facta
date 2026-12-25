import type { HistoryResult, HistoryVersion } from "../app/index.ts";
import { decodeHlc, type HlcString } from "../core/hlc.ts";
import type { MemoryRecord } from "../core/ports/index.ts";
import type { MemoryDetail, MemoryListItem, VersionEntry } from "./api-types.ts";

/* Service and store results to the API's shapes. */

const PREVIEW_CHARS = 280;

const isoOf = (hlc: HlcString): string => new Date(decodeHlc(hlc).wallMs).toISOString();

/** Null for a memory whose content is gone: there is nothing to list. */
export function listItem(record: MemoryRecord): MemoryListItem | null {
  const { content } = record;
  if (content === null) return null;
  return {
    id: record.id,
    scope: content.scope,
    kind: content.kind,
    preview: content.text.slice(0, PREVIEW_CHARS),
    pinned: record.pinned,
    source: record.source,
    createdAt: new Date(record.createdAt).toISOString(),
    updatedAt: isoOf(record.hlc),
  };
}

/** `chain` holds every version, `head` included: the oldest says when the memory was first learned. */
export function memoryDetail(head: MemoryRecord, chain: readonly MemoryRecord[]): MemoryDetail | null {
  const item = listItem(head);
  if (item === null || head.content === null) return null;
  const createdAt = new Date(Math.min(head.createdAt, ...chain.map((version) => version.createdAt))).toISOString();
  return { ...item, createdAt, text: head.content.text, tags: head.content.tags, versionCount: chain.length };
}

function stateOf(version: HistoryVersion): VersionEntry["state"] {
  if (version.status === "forgotten") return "forgotten";
  if (version.trimmedBy !== null) return "trimmed";
  return version.status === "live" ? "head" : version.status;
}

export function versionEntry(version: HistoryVersion, opType: string): VersionEntry {
  return {
    versionId: version.id,
    opType,
    at: isoOf(version.hlc),
    deviceId: version.deviceId,
    agent: version.origin?.agent ?? null,
    sessionId: version.origin?.sessionId ?? null,
    text: version.text,
    state: stateOf(version),
  };
}

/** Newest first. A version's id is the opId of the op that made it. */
export function versionEntries(history: HistoryResult): VersionEntry[] {
  const types = new Map(history.events.map((event) => [event.opId, event.type]));
  return history.versions.map((version) => versionEntry(version, types.get(version.id) ?? "unknown")).reverse();
}
