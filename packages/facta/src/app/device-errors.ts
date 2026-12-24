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
