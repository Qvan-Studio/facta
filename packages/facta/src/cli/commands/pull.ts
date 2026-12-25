import { runFromTerminal } from "../sync-command.ts";

/* `facta pull`: see ../sync-command.ts. */

export const run = (args: readonly string[]): Promise<number> => runFromTerminal("pull", args);
