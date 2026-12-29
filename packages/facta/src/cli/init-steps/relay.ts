import { loadConfig, saveRelayUrl } from "../../home/config.ts";
import { StepFailure, type InitContext, type InitStep, type RelaySetup, type StepPlan } from "./contract.ts";

/*
 * `--relay <url>`: saves the relay in config.json and registers this device's sync group there.
 * The bootstrap is already sealed and signed (#29), so the recovery phrase is never asked for.
 * A registered group stays on its relay; until it is registered the URL can be corrected.
 */

const NO_KEYS = "no sync keys yet, so nothing is registered; run facta init --relay <url> in a terminal";

function setupOf({ relay }: InitContext): RelaySetup {
  if (relay === undefined) throw new Error("the relay step runs only with --relay");
  return relay;
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : "unknown error");

async function plan(ctx: InitContext): Promise<StepPlan> {
  const relay = setupOf(ctx);
  const configured = (await loadConfig(ctx.paths)).relay?.url;
  // Throws for another relay than the registered one: a plain error, so nothing at all is changed.
  const state = await relay.state();
  if (configured === relay.url && state === "registered") {
    return { state: "present", detail: `already registered on ${relay.url}` };
  }
  const instead = configured === undefined || configured === relay.url ? "" : ` instead of ${configured}`;
  return { state: "change", detail: `sync through ${relay.url}${instead}` };
}

/** For a group of unknown origin, before anything is saved: does this relay have it? */
async function check(relay: RelaySetup): Promise<void> {
  try {
    await relay.verify();
  } catch (error) {
    throw new StepFailure(
      `could not check the sync group on ${relay.url}: ${messageOf(error)}`,
      "Nothing was changed. Use the relay this group is registered on; changing relays is not supported yet.",
    );
  }
}

async function register(relay: RelaySetup): Promise<void> {
  const manual = `The relay is saved. Run facta sync, or facta init --relay <url> again (a mistyped URL can still be corrected), when it is reachable. A create token for the relay is taken only from facta init --relay, with FACTA_RELAY_CREATE_TOKEN set.`;
  try {
    await relay.register();
  } catch (error) {
    throw new StepFailure(`could not register: ${messageOf(error)}`, manual);
  }
  // A daemon that has not seen the new keys yet answers without registering.
  if ((await relay.state()) !== "registered") throw new StepFailure("the sync group was not registered", manual);
}

async function apply(ctx: InitContext): Promise<void> {
  const relay = setupOf(ctx);
  const state = await relay.state();
  if (state === "unverified") await check(relay);
  if ((await loadConfig(ctx.paths)).relay?.url !== relay.url) await saveRelayUrl(ctx.paths, relay.url);
  if (state === "no-keys") return ctx.print(NO_KEYS);
  if (state === "unregistered") {
    await register(relay);
    ctx.print(`sync group registered on ${relay.url}`);
  }
  try {
    await relay.requestSync();
  } catch (error) {
    // Registration is done; the daemon's loop, or `facta sync`, moves the ops later.
    ctx.print(`The first sync failed: ${messageOf(error)}`);
  }
}

export const relay: InitStep = { name: "relay", plan, apply };
