import { ClaudeCliError } from "../agents/claude-code.ts";
import { AgentFileError } from "../agents/json-file.ts";
import { StepFailure } from "./contract.ts";

/*
 * What can go wrong with an agent tool's own files and CLI, as a StepFailure: the other steps still
 * run. Anything else (a bug, Facta's own config) is thrown on and stops init.
 */

/** As `fs` raises them: read-only (a home-manager link), not permitted, and the like. */
const isSystemError = (error: unknown): error is NodeJS.ErrnoException =>
  error instanceof Error && "code" in error && typeof error.code === "string" && "syscall" in error && typeof error.syscall === "string";

/** Runs `work`, which touches `file`. A system error's own message is dropped: it may name a temporary file. */
export async function forAgent<T>(file: string, manual: string, work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof AgentFileError || error instanceof ClaudeCliError) throw new StepFailure(error.message, manual);
    if (isSystemError(error)) throw new StepFailure(`Cannot read or write ${file} (${error.code}).`, manual);
    throw error;
  }
}

/** Several failures of one step as one, so that none of them goes unreported. */
export function combined(failures: readonly StepFailure[]): StepFailure {
  return new StepFailure(
    failures.map((failure) => failure.message).join(" "),
    failures.map((failure) => failure.manual).join("\n  "),
  );
}
