import type { MemoryScope } from "../core/op/types.ts";
import { NoRepositoryScopeError } from "./errors.ts";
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

/** The daemon resolves any remote; the service's own input schema rejects a scope it cannot hold (-32602). */
export function asScope(scope: string | null): MemoryScope {
  return scope as MemoryScope;
}

export function requireRepoScope(scopes: RequestScopes): string {
  if (scopes.repo === null) throw new NoRepositoryScopeError();
  return scopes.repo.scope;
}

/** `repo` needs a repository; omitted means the repository when there is one, else global. */
export function writeScope(requested: "repo" | "global" | undefined, scopes: RequestScopes): MemoryScope {
  if (requested === "global") return "global";
  if (requested === "repo") return asScope(requireRepoScope(scopes));
  return asScope(scopes.currentScope ?? "global");
}

/** `all` (or omitted) leaves `scopes` out so the service applies its own default. */
export function recallScopes(requested: "repo" | "global" | "all" | undefined, scopes: RequestScopes): MemoryScope[] | undefined {
  if (requested === "repo") return [asScope(requireRepoScope(scopes))];
  if (requested === "global") return ["global"];
  return undefined;
}
