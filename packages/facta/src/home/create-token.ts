/*
 * The relay's create token, which only `facta init --relay` uses (docs/design.md, "Sync"). It is a
 * secret: nothing stores it, and no program or daemon that Facta starts is handed it.
 */

export const CREATE_TOKEN_ENV = "FACTA_RELAY_CREATE_TOKEN";

/** `env` without the token, for a process that must not get it. */
export function withoutCreateToken(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const { [CREATE_TOKEN_ENV]: _token, ...rest } = env;
  return rest;
}
