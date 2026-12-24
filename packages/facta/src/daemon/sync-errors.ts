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
