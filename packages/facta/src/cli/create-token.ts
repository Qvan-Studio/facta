import { CREATE_TOKEN_ENV } from "../home/create-token.ts";
import { MAX_CREATE_TOKEN_CHARS } from "../ipc/methods.ts";

/** Printable ASCII with no space at either end: fetch trims those, and the relay compares exactly. */
const HEADER_VALUE = /^[!-~]([ -~]*[!-~])?$/;

/** The token from `env`, taken out of it so that the programs `init` runs do not inherit it. */
export function takeCreateToken(env: NodeJS.ProcessEnv): string | undefined {
  const token = env[CREATE_TOKEN_ENV];
  delete env[CREATE_TOKEN_ENV];
  return token;
}

/** Throws before anything is sent. The message never repeats the value. */
export function checkCreateToken(token: string): void {
  if (token === "") throw new Error(`${CREATE_TOKEN_ENV} is set but empty; unset it or give it a value`);
  if (token.length > MAX_CREATE_TOKEN_CHARS || !HEADER_VALUE.test(token)) {
    const allowed = `up to ${MAX_CREATE_TOKEN_CHARS} printable ASCII characters, with no space at either end`;
    throw new Error(`${CREATE_TOKEN_ENV} cannot be sent: it must be ${allowed}`);
  }
}
