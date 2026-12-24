export type KeyFileErrorCode = "missing" | "corrupt" | "insecure-permissions";

/** The message names the file and, where there is one, the fix. It never holds key material. */
export class KeyFileError extends Error {
  readonly code: KeyFileErrorCode;
  constructor(code: KeyFileErrorCode, message: string) {
    super(message);
    this.name = "KeyFileError";
    this.code = code;
  }
}
