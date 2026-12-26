import type { InitContext, InitStep } from "../init-steps/contract.ts";
import { claudeCode } from "./claude-code.ts";
import { codex } from "./codex.ts";
import { daemon } from "./daemon.ts";
import { data } from "./data.ts";
import { guarded } from "./guarded.ts";
import { programs } from "./programs.ts";
import { serviceStep } from "./service.ts";

/*
 * The steps of `facta uninstall`, in the order they run. The agents come first, so that none starts
 * the daemon again while the rest is removed; `data` comes last and only with `--purge`.
 */

const byHand =
  (what: string) =>
  ({ paths }: InitContext): string =>
    `${what} by hand. Facta's home is ${paths.home}.`;

const STEPS: readonly InitStep[] = [
  guarded(claudeCode, byHand("Remove Facta's MCP server and hooks from Claude Code")),
  guarded(codex, byHand("Delete [mcp_servers.facta] from Codex's config.toml")),
  guarded(serviceStep, byHand("Remove the Facta service")),
  guarded(daemon, byHand("Stop the Facta daemon")),
  guarded(programs, byHand("Delete Facta's versions in versions/, and current,")),
];

const PURGE: InitStep = guarded(data, byHand("Delete the data"));

export const uninstallSteps = (purge: boolean): readonly InitStep[] => (purge ? [...STEPS, PURGE] : STEPS);
