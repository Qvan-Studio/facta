import { z } from "zod";
import { finalizeCandidates, type FactToRemember } from "../core/extraction/candidates.ts";
import { redactEntries } from "../core/extraction/sent-text.ts";
import { sliceEntries } from "../core/extraction/slice.ts";
import { ExtractorError } from "../core/ports/index.ts";
import type { CandidateFact, ExtractionJob, ExtractionQueue, ExtractionSkipReason, Extractor } from "../core/ports/index.ts";
import { sessionEligibility } from "../core/session-eligibility.ts";
import { filterTranscript, type TranscriptEntry } from "../core/transcript-filter.ts";
import type { MemoryService } from "./memory-service.ts";

/*
 * One extraction job, from a claimed row to saved memories. Privacy rules live here: only
 * filtered and redacted entries reach the extractor, and nothing is logged but counts, codes and
 * the job id. Nothing is saved until every slice was answered, so a failed extraction leaves no
 * facts behind. A run that fails or stops while saving can be run again: its facts are then saved
 * again, and only the duplicate check in `rememberExtracted` keeps them from doubling. That check
 * needs an embedding, so without one a second copy is stored. A fact that would replace a memory
 * the user wrote is dropped.
 */

export type TranscriptReadCode = "transcript_missing" | "transcript_outside_root" | "transcript_too_large";

export class TranscriptReadError extends Error {
  readonly code: TranscriptReadCode;

  constructor(code: TranscriptReadCode) {
    super(code);
    this.name = "TranscriptReadError";
    this.code = code;
  }
}

export interface ExtractSessionDeps {
  readonly queue: ExtractionQueue;
  readonly extractor: Extractor;
  /** Throws TranscriptReadError. */
  readonly readTranscriptLines: (path: string) => Promise<readonly string[]>;
  readonly memory: Pick<MemoryService, "rememberExtracted">;
  readonly now: () => number;
  readonly log: (event: string, fields: Record<string, string | number>) => void;
}

export const RETRY_DELAYS_MS = [60_000, 300_000, 1_800_000] as const;

export type ExtractionOutcome = "idle" | "done" | "retry" | "failed";

const AGENT = "claude-code";
const EntrypointSchema = z.looseObject({ entrypoint: z.string() });

/** The first record that names how the session was started. */
function firstEntrypoint(lines: readonly string[]): string | undefined {
  for (const line of lines) {
    try {
      const record = EntrypointSchema.safeParse(JSON.parse(line));
      if (record.success) return record.data.entrypoint;
    } catch {
      // A broken line says nothing about the session.
    }
  }
  return undefined;
}

type Loaded =
  | { readonly skip: NonNullable<ExtractionSkipReason> }
  | { readonly skip: null; readonly fresh: readonly TranscriptEntry[]; readonly total: number };

/** The entries not yet extracted, or why there are none. */
async function loadEntries(deps: ExtractSessionDeps, job: ExtractionJob): Promise<Loaded> {
  const lines = await deps.readTranscriptLines(job.transcriptPath);
  const eligibility = sessionEligibility({
    gitTopLevel: job.repoRoot === "" ? null : job.repoRoot,
    entrypoint: firstEntrypoint(lines),
  });
  if (!eligibility.eligible) return { skip: eligibility.reason };
  const { entries, dropped } = filterTranscript(lines);
  if (entries.length === 0 && dropped.non_interactive > 0) return { skip: "non_interactive" };
  // Redacted as a whole session: the key for a fresh entry can sit in one already extracted.
  const fresh = redactEntries(entries).slice(job.entriesDone);
  return fresh.length === 0 ? { skip: "no_new_entries" } : { skip: null, fresh, total: entries.length };
}

async function extractAll(
  deps: ExtractSessionDeps,
  job: ExtractionJob,
  fresh: readonly TranscriptEntry[],
  signal: AbortSignal,
): Promise<readonly CandidateFact[]> {
  const { slices, skipped } = sliceEntries(fresh);
  deps.log("extracting", { jobId: job.id, slices: slices.length, skippedEntries: skipped });
  const answers: CandidateFact[] = [];
  for (const entries of slices) {
    signal.throwIfAborted();
    const slice = { sessionId: job.sessionId, repoScope: job.repoScope, entries };
    answers.push(...(await deps.extractor.extract(slice, signal)));
  }
  return answers;
}

/** Returns how many facts were saved; the others are already covered by a memory the user wrote. */
async function saveFacts(deps: ExtractSessionDeps, job: ExtractionJob, facts: readonly FactToRemember[]): Promise<number> {
  const call = { agent: AGENT, sessionId: job.sessionId };
  let saved = 0;
  for (const fact of facts) {
    if ((await deps.memory.rememberExtracted(call, { ...fact, tags: [...fact.tags] })) !== null) saved += 1;
  }
  return saved;
}

async function runJob(deps: ExtractSessionDeps, job: ExtractionJob, signal: AbortSignal): Promise<"done"> {
  const loaded = await loadEntries(deps, job);
  if (loaded.skip !== null) {
    await deps.queue.complete(job.id, { entriesDone: job.entriesDone, factsSaved: 0, skipReason: loaded.skip, now: deps.now() });
    deps.log("job_skipped", { jobId: job.id, reason: loaded.skip });
    return "done";
  }
  const facts = finalizeCandidates(await extractAll(deps, job, loaded.fresh, signal), job.repoScope);
  const saved = await saveFacts(deps, job, facts);
  await deps.queue.complete(job.id, { entriesDone: loaded.total, factsSaved: saved, skipReason: null, now: deps.now() });
  deps.log("job_done", { jobId: job.id, factsSaved: saved, keptUserMemory: facts.length - saved });
  return "done";
}

function errorCode(error: unknown): string {
  return error instanceof ExtractorError || error instanceof TranscriptReadError ? error.code : "internal_error";
}

async function failJob(deps: ExtractSessionDeps, job: ExtractionJob, error: unknown): Promise<"retry" | "failed"> {
  const code = errorCode(error);
  const delay = error instanceof ExtractorError && error.retryable ? RETRY_DELAYS_MS[job.attempts - 1] : undefined;
  const now = deps.now();
  await deps.queue.fail(job.id, { code, retryAt: delay === undefined ? null : now + delay, now });
  deps.log("job_failed", { jobId: job.id, code, attempts: job.attempts });
  return delay === undefined ? "failed" : "retry";
}

/** Runs the oldest due job. A job stopped by `signal` stays running, so the next start requeues it. */
export async function runNextExtractionJob(deps: ExtractSessionDeps, signal: AbortSignal): Promise<ExtractionOutcome> {
  if (signal.aborted) return "idle";
  const job = await deps.queue.claimNext(deps.now());
  if (job === null) return "idle";
  try {
    return await runJob(deps, job, signal);
  } catch (error) {
    if (signal.aborted) return "idle";
    return failJob(deps, job, error);
  }
}
