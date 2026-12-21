import { parseArgs } from "node:util";
import { runDaemon } from "../../daemon/main.ts";

/** `facta daemon`: runs in the foreground. It takes no flags; FACTA_HOME selects the home. */
export async function run(args: readonly string[]): Promise<number> {
  try {
    parseArgs({ args: [...args], options: {}, allowPositionals: false, strict: true });
  } catch (error) {
    process.stderr.write(`facta daemon: ${error instanceof Error ? error.message : "invalid arguments"}\n`);
    return 2;
  }
  return runDaemon();
}
