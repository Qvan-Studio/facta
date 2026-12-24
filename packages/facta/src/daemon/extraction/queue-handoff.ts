import type { ExtractionQueue } from "../../core/ports/index.ts";
import type { TranscriptHandoff } from "../extraction-handoff.ts";
import { asScope } from "../scope-context.ts";

/*
 * Where the hook route's job goes while extraction is on. One database write and nothing else:
 * Claude Code gives SessionEnd hooks 1.5 seconds, and Stop fires after every turn.
 */

/** A `stop` waits, and each further one pushes the wait back: the session is still going. */
export const STOP_DEBOUNCE_MS = 10 * 60_000;

export function createQueueHandoff(
  queue: ExtractionQueue,
  worker: { wake(): void },
  now: () => number,
  newId: () => string,
): TranscriptHandoff {
  return {
    async submit(job) {
      const at = now();
      const notBefore = job.event === "stop" ? at + STOP_DEBOUNCE_MS : at;
      await queue.enqueue({
        id: newId(),
        sessionId: job.sessionId,
        transcriptPath: job.transcriptPath,
        repoScope: asScope(job.repoScope),
        repoRoot: job.repoRoot,
        notBefore,
        now: at,
      });
      if (notBefore <= at) worker.wake();
      return "queued";
    },
  };
}
