import { claudeCode } from "./claude-code.ts";
import { codex } from "./codex.ts";
import { config } from "./config.ts";
import type { InitStep } from "./contract.ts";
import { current } from "./current.ts";
import { daemonRefresh } from "./daemon-refresh.ts";
import { home } from "./home.ts";
import { identity } from "./identity.ts";
import { launchers } from "./launchers.ts";
import { model } from "./model.ts";
import { preflight } from "./preflight.ts";
import { token } from "./token.ts";
import { version } from "./version.ts";

export { DaemonRefusedError, StepFailure, type InitContext, type InitStep, type StepPlan } from "./contract.ts";

/* The steps of `facta init`, in the order they run. */

export const INIT_STEPS: readonly InitStep[] = [
  preflight,
  home,
  token,
  identity,
  // #29: recovery-phrase goes here; it extends the key file.
  config,
  model,
  version,
  launchers,
  current,
  // #27: the service step goes here, after `current`.
  daemonRefresh,
  claudeCode,
  codex,
  // #33: `--relay` adds its step and flag (cli/commands/init.ts).
];
