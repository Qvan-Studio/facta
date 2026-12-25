import type { SyncService } from "./types.ts";

/*
 * The one way to wrap a sync service. A hook is handed the call already bound to the caller's
 * arguments, so a wrapper cannot drop one. TypeScript would accept a hand-written method that takes
 * fewer parameters than the one it replaces, which is how `resync` was once lost.
 */

export type Hook<F> = F extends (...args: infer A) => Promise<infer R>
  ? (next: () => Promise<R>, ...args: A) => Promise<R>
  : never;

export type SyncHooks = { readonly [K in keyof SyncService]?: Hook<SyncService[K]> };

function around<A extends unknown[], R>(
  call: (...args: A) => Promise<R>,
  hook: ((next: () => Promise<R>, ...args: A) => Promise<R>) | undefined,
): (...args: A) => Promise<R> {
  return hook === undefined ? call : (...args) => hook(() => call(...args), ...args);
}

/** `service` with each hooked method run through its hook. */
export function hookSync(service: SyncService, hooks: SyncHooks): SyncService {
  // Every method is named: a new one is a type error here until it is passed on.
  return {
    registerGroup: around(service.registerGroup, hooks.registerGroup),
    push: around(service.push, hooks.push),
    pull: around(service.pull, hooks.pull),
    syncOnce: around(service.syncOnce, hooks.syncOnce),
  };
}
