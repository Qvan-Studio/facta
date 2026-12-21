/** Thrown when `transact` is called from inside a `transact` callback. */
export class NestedTransactionError extends Error {
  constructor() {
    super("transact cannot be called from inside a transact callback");
    this.name = "NestedTransactionError";
  }
}

export interface WriteLock {
  /** Runs `task` after every earlier task settled, so writes run in call order. */
  run<T>(task: () => T): Promise<T>;
  /** Resolves once every task started so far has settled. */
  idle(): Promise<void>;
}

/** An async FIFO lock: a promise chain. A task that throws does not block the next one. */
export function createWriteLock(): WriteLock {
  let tail: Promise<unknown> = Promise.resolve();
  return {
    run<T>(task: () => T): Promise<T> {
      const result = tail.then(task);
      tail = result.then(
        () => undefined,
        () => undefined,
      );
      return result;
    },
    idle: () => tail.then(() => undefined),
  };
}
