import { runFromTerminal } from "../sync-command.ts";

/* `facta sync`: see ../sync-command.ts. */

export const run = (args: readonly string[]): Promise<number> => runFromTerminal("sync", args);
