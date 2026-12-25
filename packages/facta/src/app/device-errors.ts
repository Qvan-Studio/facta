/* A device command that was refused. The message is ours and is shown to the user. */

export class DeviceCommandError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DeviceCommandError";
  }
}

export const CURRENT_DEVICE = 'This is the current device. Use "facta device reset" to give it a new identity.';

export const DATED_AHEAD =
  "A key change of this group is dated ahead of this device's clock, so a new key would not count yet. " +
  "Check the clocks and try again.";

/*
 * A rotation this run did not make. It names no older phrase as the one that works: a rotation that
 * an earlier run left unsent goes out with this run's first push, or went out since.
 */
export const NOT_ROTATED =
  "This rotation did not happen: the phrase just shown does not count. Keep every phrase you had before.";
