import { readDaemonInfo } from "../../home/daemon-info.ts";
import { readInstallJson } from "../../home/installed-home.ts";
import { switchCurrent } from "../install/current-link.ts";
import { installLayout } from "../install/layout.ts";
import { claudeCode } from "./claude-code.ts";
import { codex } from "./codex.ts";
import { DaemonRefusedError, StepFailure, type InitContext } from "./contract.ts";
import { installAndStart, ownService, stopDaemon } from "./service-control.ts";

/*
 * Back to the version before, after its successor's daemon did not come up. The agents and the
 * service are set up again: the two versions may run different Nodes (install.json), and the failed
 * one's path may not exist after the switch.
 */

/** Runs `work` and prints a step failure instead of stopping the rollback. */
async function attempt(ctx: InitContext, work: () => Promise<void>): Promise<void> {
  try {
    await work();
  } catch (error) {
    if (!(error instanceof StepFailure)) throw error;
    ctx.print(error.message);
    ctx.print(error.manual);
  }
}

/**
 * After a protocol change the restored daemon refuses this newer package, which is running the
 * rollback. It is up all the same when `daemon.json` names its version.
 */
function acceptingRefusal(ctx: InitContext): InitContext["daemon"] {
  return {
    shutdown: () => ctx.daemon.shutdown(),
    async version() {
      try {
        return await ctx.daemon.version();
      } catch (error) {
        const named = (await readDaemonInfo(ctx.paths))?.daemonVersion;
        if (!(error instanceof DaemonRefusedError) || named !== ctx.version) throw error;
        return ctx.version;
      }
    },
  };
}

async function restartOld(ctx: InitContext): Promise<void> {
  const service = await ownService(ctx);
  if (service === null) return stopDaemon(ctx);
  await installAndStart({ ...ctx, daemon: acceptingRefusal(ctx) }, service);
  ctx.print(`Facta ${ctx.version} is running again.`);
}

export async function rollBack(ctx: InitContext, previous: string): Promise<void> {
  const layout = installLayout(ctx.paths.home);
  await switchCurrent(layout, previous, { platform: ctx.platform });
  ctx.print(`Switched current back to ${previous}.`);
  const install = await readInstallJson(layout.versionDir(previous));
  const old: InitContext = { ...ctx, version: previous, nodePath: install?.nodePath ?? ctx.nodePath, nodeCopyFrom: null };
  for (const step of [claudeCode, codex]) {
    await attempt(old, async () => {
      if ((await step.plan(old)).state === "change") await step.apply(old);
    });
  }
  await attempt(old, () => restartOld(old));
}
