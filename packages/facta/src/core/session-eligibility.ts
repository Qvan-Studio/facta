import { INTERACTIVE_ENTRYPOINTS } from "./transcript-filter.ts";

export type Eligibility =
  | { readonly eligible: true }
  | { readonly eligible: false; readonly reason: "outside_git_repo" | "non_interactive" };

/**
 * The pure decision behind "sessions outside a git repository never become memories" and "only
 * interactive sessions are ingested". Callers resolve the inputs (I/O stays outside the core):
 * `gitTopLevel` is the repository root found from the session cwd, null outside a repository;
 * `entrypoint` comes from the transcript records or the hook environment. The repository check
 * comes first. Explicit saves through the MCP `remember` tool are not sessions and are not gated.
 */
export function sessionEligibility(input: {
  readonly gitTopLevel: string | null;
  readonly entrypoint: string | undefined;
}): Eligibility {
  if (input.gitTopLevel === null) return { eligible: false, reason: "outside_git_repo" };
  if (input.entrypoint === undefined || !INTERACTIVE_ENTRYPOINTS.includes(input.entrypoint)) {
    return { eligible: false, reason: "non_interactive" };
  }
  return { eligible: true };
}
