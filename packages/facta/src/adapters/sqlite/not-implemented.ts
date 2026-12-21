import type { MemoryReads, UsageStore, VectorStore } from "../../core/ports/index.ts";

/** A Store method whose SQLite implementation belongs to another issue. */
export class NotImplementedError extends Error {
  readonly issue: string;
  constructor(issue: string) {
    super(`Not implemented in the SQLite store yet (see ${issue}).`);
    this.name = "NotImplementedError";
    this.issue = issue;
  }
}

const ISSUE = "#16";

/** No silent stub results: every method #16 implements rejects (or throws, when synchronous). */
export function notImplemented(): never {
  throw new NotImplementedError(ISSUE);
}

// eslint-disable-next-line @typescript-eslint/require-await
const reject = async (): Promise<never> => notImplemented();

export const memoryReadsStub: MemoryReads = {
  get: reject,
  heads: reject,
  scopeCounts: reject,
  nearestInScope: reject,
  hybridSearch: reject,
  nearest: reject,
  contextCandidates: reject,
  chain: reject,
  pruneCandidates: reject,
  trimCandidates: reject,
};

export const usageStub: UsageStore = {
  markSurfaced: reject,
  markSurfacedTouch: reject,
  recordUsage: reject,
  usage: reject,
};

export const vectorsStub: VectorStore = {
  pending: reject,
  set: reject,
  backlog: reject,
};
