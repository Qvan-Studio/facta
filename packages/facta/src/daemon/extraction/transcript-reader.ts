import { constants } from "node:fs";
import { open, realpath, type FileHandle } from "node:fs/promises";
import { isAbsolute, relative, sep } from "node:path";
import { TranscriptReadError } from "../../app/extract-session.ts";
import { TRANSCRIPT_MAX_BYTES } from "../limits.ts";

/*
 * The only place the daemon opens a transcript. The hook route checked the path when it was
 * handed over; this checks again at read time, on the resolved path and on the open file, so a
 * path that changed in between cannot turn the daemon into a way to read arbitrary files.
 */

export interface TranscriptReaderLimits {
  readonly maxBytes?: number;
  /** The user who must own the file; undefined where the OS has no user ids (Windows). */
  readonly uid?: number | undefined;
}

// No following a link swapped in after realpath, and no blocking on a FIFO. Windows has neither flag.
const OPEN_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

const missing = (): TranscriptReadError => new TranscriptReadError("transcript_missing");

async function isUnder(path: string, roots: readonly string[]): Promise<boolean> {
  for (const root of roots) {
    const resolved = await realpath(root).catch(() => null);
    if (resolved === null) continue;
    const inside = relative(resolved, path);
    if (inside !== "" && inside !== ".." && !inside.startsWith(`..${sep}`) && !isAbsolute(inside)) return true;
  }
  return false;
}

async function readChecked(handle: FileHandle, maxBytes: number, uid: number | undefined): Promise<string> {
  const info = await handle.stat();
  if (!info.isFile() || (uid !== undefined && info.uid !== uid)) throw missing();
  if (info.size > maxBytes) throw new TranscriptReadError("transcript_too_large");
  const content = await handle.readFile();
  if (content.byteLength > maxBytes) throw new TranscriptReadError("transcript_too_large"); // it grew
  return content.toString("utf8");
}

export function createTranscriptReader(
  roots: readonly string[],
  limits: TranscriptReaderLimits = {},
): (path: string) => Promise<readonly string[]> {
  const maxBytes = limits.maxBytes ?? TRANSCRIPT_MAX_BYTES;
  const uid = "uid" in limits ? limits.uid : process.getuid?.();
  return async (path) => {
    const real = await realpath(path).catch(() => {
      throw missing();
    });
    if (!real.endsWith(".jsonl") || !(await isUnder(real, roots))) {
      throw new TranscriptReadError("transcript_outside_root");
    }
    const handle = await open(real, OPEN_FLAGS).catch(() => {
      throw missing();
    });
    try {
      return (await readChecked(handle, maxBytes, uid)).split("\n");
    } finally {
      await handle.close();
    }
  };
}
