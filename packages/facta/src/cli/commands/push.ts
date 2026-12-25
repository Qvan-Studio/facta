import { runFromTerminal } from "../sync-command.ts";

/* `facta push`: see ../sync-command.ts. */

export const run = (args: readonly string[]): Promise<number> => runFromTerminal("push", args);
