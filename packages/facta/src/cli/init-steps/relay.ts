import { loadConfig, saveRelayUrl } from "../../home/config.ts";
import { StepFailure, type InitContext, type InitStep, type RelaySetup, type StepPlan } from "./contract.ts";

/*
 * `--relay <url>`: saves the relay in config.json and registers this device's sync group there.
 * The bootstrap is already sealed and signed (#29), so the recovery phrase is never asked for.
 */

const ANOTHER_RELAY = "a relay is already configured; changing relays is not supported yet";
const NO_KEYS = "no sync keys yet, so nothing is registered; run facta init --relay <url> in a terminal";

function setupOf({ relay }: InitContext): RelaySetup {
  if (relay === undefined) throw new Error("the relay step runs only with --relay");
  return relay;
}

async function plan(ctx: InitContext): Promise<StepPlan> {
  const relay = setupOf(ctx);
  const configured = (await loadConfig(ctx.paths)).relay?.url;
  // Thrown, not a StepFailure: nothing at all is changed.
  if (configured !== undefined && configured !== relay.url) throw new Error(ANOTHER_RELAY);
  if (configured === relay.url && (await relay.state()) === "registered") {
    return { state: "present", detail: `already registered on ${relay.url}` };
  }
  return { state: "change", detail: `sync through ${relay.url}` };
}

async function register(relay: RelaySetup): Promise<void> {
  const manual = `The relay is saved. Run facta sync, or facta init --relay ${relay.url} again, when it is reachable.`;
  try {
    await relay.register();
  } catch (error) {
    throw new StepFailure(`could not register: ${error instanceof Error ? error.message : "unknown error"}`, manual);
  }
  // A daemon that has not seen the new keys yet answers without registering.
  if ((await relay.state()) !== "registered") throw new StepFailure("the sync group was not registered", manual);
}

async function apply(ctx: InitContext): Promise<void> {
  const relay = setupOf(ctx);
  if ((await loadConfig(ctx.paths)).relay === null) await saveRelayUrl(ctx.paths, relay.url);
  const state = await relay.state();
  if (state === "no-keys") return ctx.print(NO_KEYS);
  if (state === "unregistered") {
    await register(relay);
    ctx.print(`sync group registered on ${relay.url}`);
  }
  try {
    await relay.requestSync();
  } catch (error) {
    // Registration is done; the daemon's loop, or `facta sync`, moves the ops later.
    ctx.print(`The first sync failed: ${error instanceof Error ? error.message : "unknown error"}`);
  }
}

export const relay: InitStep = { name: "relay", plan, apply };
