import { join } from "node:path";
import { factaPaths } from "../../home/paths.ts";

/*
 * `facta relay`: the self-hosted relay, with its data under FACTA_HOME unless told otherwise. It
 * takes the flags and environment of `facta-relay`; exit 0 on SIGINT or SIGTERM, 1 when it cannot
 * start, 2 on usage.
 */
export async function run(args: readonly string[]): Promise<number> {
  let dataDir: string;
  try {
    dataDir = join(factaPaths().home, "relay");
  } catch (error) {
    process.stderr.write(`facta relay: ${error instanceof Error ? error.message : "cannot resolve FACTA_HOME"}\n`);
    return 1;
  }
  const { loadRelay } = await import("../wire.ts");
  const { runRelayCli } = await loadRelay();
  return runRelayCli(args, process.env, { dataDir });
}
