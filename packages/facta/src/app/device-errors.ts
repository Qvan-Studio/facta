/* A device command that was refused. The message is ours and is shown to the user. */

export class DeviceCommandError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DeviceCommandError";
  }
}

export const CURRENT_DEVICE = 'This is the current device. Use "facta device reset" to give it a new identity.';
