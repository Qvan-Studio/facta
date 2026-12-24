/* A device command that was refused. The message is ours and is shown to the user. */

export class DeviceCommandError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DeviceCommandError";
  }
}
