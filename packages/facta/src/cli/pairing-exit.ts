import type { PairResult } from "../app/pairing-channel.ts";

/* How `facta pair` and `facta join` end: what is said and the exit code. */

export const NO_RELAY = "no relay configured; run facta init --relay <url>";

type Aborted = Extract<PairResult, { status: "aborted" }>["reason"];

const WHY: Readonly<Record<Aborted, string>> = {
  "codes-dont-match": "Codes don't match. Pairing aborted; nothing was shared.",
  cancelled: "Pairing cancelled.",
  timeout: "Pairing timed out.",
  "protocol-error": "Pairing aborted: the other side sent something unexpected.",
  "code-in-use": 'This pairing code is already in use. Run "facta pair" again.',
};

interface Out {
  readonly out: (line: string) => void;
  readonly err: (line: string) => void;
}

export function exitFor(io: Out, result: PairResult, success: string): number {
  if (result.status === "paired") {
    io.out(success);
    return 0;
  }
  io.err(WHY[result.reason]);
  return 1;
}

export function failed(io: Out, command: string, error: unknown, code = 1): number {
  io.err(`facta ${command}: ${error instanceof Error ? error.message : "unknown error"}`);
  return code;
}
