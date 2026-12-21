import { resolveRepo, type RepoInfo } from "./repo-detect.ts";

export interface RequestScopes {
  readonly repo: RepoInfo | null;
  readonly currentScope: string | null;
  /** `[repo.scope, 'global']` inside a repository, else `['global']`. */
  readonly scopes: string[];
}

/** Resolves a client-supplied `cwd` to the scopes one request may read and write. */
export async function resolveRequestScopes(cwd?: string): Promise<RequestScopes> {
  const repo = cwd === undefined ? null : await resolveRepo(cwd);
  return repo === null
    ? { repo: null, currentScope: null, scopes: ["global"] }
    : { repo, currentScope: repo.scope, scopes: [repo.scope, "global"] };
}
