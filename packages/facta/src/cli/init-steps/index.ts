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
import { recoveryPhrase } from "./recovery-phrase.ts";
import { service } from "./service.ts";
import { token } from "./token.ts";
import { version } from "./version.ts";

export { relay } from "./relay.ts";
export { DaemonRefusedError, StepFailure, type InitContext, type InitStep, type StepPlan } from "./contract.ts";

/* The steps of `facta init`, in the order they run. */

export const INIT_STEPS: readonly InitStep[] = [
  preflight,
  home,
  token,
  identity,
  recoveryPhrase, // extends the key file that identity creates
  config,
  model,
  version,
  launchers,
  current,
  service,
  daemonRefresh,
  claudeCode,
  codex,
  // `--relay` appends the `relay` step (cli/commands/init.ts).
];

/**
 * The steps of `facta upgrade`: what a new version brings. It has its own check of the version
 * (preflight refuses every downgrade), and the home is already set up.
 */
export const UPGRADE_STEPS: readonly InitStep[] = [model, version, launchers, current, service, daemonRefresh, claudeCode, codex];
