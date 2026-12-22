import { lstat } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { TRANSCRIPT_MAX_BYTES } from "./limits.ts";

/* Where a finished session's transcript goes. Only the path is handed over; #24 reads it later. */

export interface TranscriptJob {
  readonly sessionId: string;
  readonly transcriptPath: string;
  readonly repoScope: string;
  readonly repoRoot: string;
  readonly event: "session-end" | "stop";
  readonly reason?: string;
  readonly at: string; // ISO time
}

export interface TranscriptHandoff {
  submit(job: TranscriptJob): Promise<"queued" | "skipped">;
}

export const disabledHandoff: TranscriptHandoff = { submit: async () => "skipped" };

export interface TranscriptLimits {
  maxBytes?: number;
  /** The user who must own the file; undefined where the OS has no user ids (Windows). */
  uid?: number | undefined;
}

/** An absolute `.jsonl` path to a regular file (not a symlink) of this user, within the size limit. */
export async function isUsableTranscript(path: string, limits: TranscriptLimits = {}): Promise<boolean> {
  if (!isAbsolute(path) || !path.endsWith(".jsonl")) return false;
  const uid = "uid" in limits ? limits.uid : process.getuid?.();
  try {
    const info = await lstat(path);
    if (!info.isFile() || info.size > (limits.maxBytes ?? TRANSCRIPT_MAX_BYTES)) return false;
    return uid === undefined || info.uid === uid;
  } catch {
    return false;
  }
}
