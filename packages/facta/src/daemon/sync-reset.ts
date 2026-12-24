import type { Crypto } from "../core/ports/index.ts";
import { SyncUnavailableError } from "./sync-errors.ts";

/*
 * A `facta device reset` the relay does not know yet (the key file says `retiring`): the new device
 * id cannot sign for anything there, so no ordinary sync runs. Local memory keeps working.
 */

const RESET_UNFINISHED_MESSAGE = 'A device reset has not finished: run "facta device reset" again.';

/** What the user has to do, or undefined when no reset is waiting. */
export function resetNotice(crypto: Crypto): string | undefined {
  const session = crypto.pendingDeviceReset();
  session?.discard();
  return session === null ? undefined : RESET_UNFINISHED_MESSAGE;
}

export function refuseUnfinishedReset(crypto: Crypto): void {
  const notice = resetNotice(crypto);
  if (notice !== undefined) throw new SyncUnavailableError(notice);
}
