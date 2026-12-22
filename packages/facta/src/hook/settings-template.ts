/* The hooks #26 merges into ~/.claude/settings.json. Exec form: no shell, no quoting. */

export interface ClaudeCodeCommandHook {
  type: "command";
  command: string;
  args: string[];
  async?: true;
  timeout?: number; // seconds
}

export interface ClaudeCodeHooks {
  hooks: Record<string, { hooks: ClaudeCodeCommandHook[] }[]>;
}

export interface ClaudeCodeHooksOptions {
  program: string; // absolute path
  prefixArgs: readonly string[];
  includeStop: boolean; // only while extraction is enabled
}

/** Seconds. A longer one would only let a hung hook stall the prompt. */
const TIMEOUT_S = 2;

export function renderClaudeCodeHooks({ program, prefixArgs, includeStop }: ClaudeCodeHooksOptions): ClaudeCodeHooks {
  const entry = (event: string, extra: Pick<ClaudeCodeCommandHook, "async" | "timeout">) => [
    { hooks: [{ type: "command" as const, command: program, args: [...prefixArgs, "hook", event], ...extra }] },
  ];
  return {
    hooks: {
      SessionStart: entry("session-start", { timeout: TIMEOUT_S }),
      UserPromptSubmit: entry("prompt", { timeout: TIMEOUT_S }),
      // No timeout: SessionEnd hooks share a 1.5 s budget, and a longer one would slow every exit.
      SessionEnd: entry("session-end", {}),
      ...(includeStop ? { Stop: entry("stop", { async: true, timeout: TIMEOUT_S }) } : {}),
    },
  };
}
