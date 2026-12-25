/* What `facta-relay` and `facta relay` run: configure, start, print one line, stop on a signal. */
import { parseRelayConfig, type RelayConfig } from "./config.ts";
import { startRelay, type RunningRelay } from "./server.ts";

const EXIT_FAILED = 1;
const EXIT_USAGE = 2;

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : "unknown error");

function untilSignalled(): Promise<void> {
  return new Promise((resolve) => {
    const stop = (): void => {
      process.off("SIGINT", stop);
      process.off("SIGTERM", stop);
      resolve();
    };
    process.on("SIGINT", stop);
    process.on("SIGTERM", stop);
  });
}

/** Resolves with the exit code, after SIGINT or SIGTERM closed the relay. */
export async function runRelayCli(
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
  defaults: Partial<RelayConfig> = {},
): Promise<number> {
  let config: RelayConfig;
  try {
    config = parseRelayConfig(argv, env, defaults);
  } catch (error) {
    process.stderr.write(`facta relay: ${messageOf(error)}\n`);
    return EXIT_USAGE;
  }
  process.stdout.on("error", () => undefined); // a closed log pipe must not stop the relay
  let relay: RunningRelay;
  try {
    relay = await startRelay(config);
  } catch (error) {
    process.stderr.write(`facta relay: ${messageOf(error)}\n`);
    return EXIT_FAILED;
  }
  const signalled = untilSignalled(); // before the line: a caller may signal as soon as it reads it
  process.stdout.write(`facta relay listening on ${relay.url}\n`);
  await signalled;
  await relay.close();
  return 0;
}
