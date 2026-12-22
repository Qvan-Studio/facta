import { isAbsolute } from "node:path";

/**
 * The directory the daemon resolves the repository scope from: the tool's `cwd` argument, else
 * `CLAUDE_PROJECT_DIR` (Claude Code sets it for stdio servers), else the shim's own directory.
 * Relative or empty values are ignored. The shim never inspects the directory or runs `git`.
 */
export function resolveWorkdir(argCwd: string | undefined, env: NodeJS.ProcessEnv, processCwd: string): string {
  if (argCwd !== undefined && isAbsolute(argCwd)) return argCwd;
  const projectDir = env.CLAUDE_PROJECT_DIR;
  if (projectDir !== undefined && isAbsolute(projectDir)) return projectDir;
  return processCwd;
}
