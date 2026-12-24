import { GIVE_UP_JOIN } from "../app/admission.ts";

/* Why the daemon cannot sync at all. The message is ours and is shown to the user. */

export class SyncUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SyncUnavailableError";
  }
}

export const NO_RELAY_MESSAGE = "no relay configured; run facta init --relay <url>";
export const BAD_KEYS_MESSAGE = "the sync keys cannot be read; see the daemon log";
export const NO_KEYS_MESSAGE = "this device has no sync keys; run facta init in a terminal";
export const JOIN_CUT_SHORT_MESSAGE =
  'a join has not finished: if none is running, run "facta pair" on the other device, then "facta join" ' +
  `here. ${GIVE_UP_JOIN}`;
export const JOIN_UNCHECKED_MESSAGE =
  'sync is paused until this device is checked against the group\'s log: run "facta sync"';
