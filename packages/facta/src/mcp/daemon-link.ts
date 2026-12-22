import type { FactaPaths } from "../home/paths.ts";
import { DaemonCallError, DaemonConnectionError, type DaemonClient } from "../ipc/client.ts";
import { JsonRpcCode } from "../ipc/jsonrpc.ts";
import type { MethodName, MethodParams, MethodResult } from "../ipc/methods.ts";
import { DaemonUnavailableError, SetupRequiredError } from "./autostart.ts";

/*
 * The shim's one connection to the daemon: opened lazily (never during the MCP handshake), shared
 * by concurrent calls, replaced when it closed. Reads are retried once when the connection drops
 * mid-call; writes never are, because a retried `remember` could save twice.
 */

/** A failure with text safe to show the model: a daemon domain message or a fixed message. */
export class DaemonToolError extends Error {
  /** The JSON-RPC code when the daemon answered, for debug logging. */
  readonly code: number | undefined;
  constructor(message: string, code?: number) {
    super(message);
    this.name = "DaemonToolError";
    this.code = code;
  }
}

export interface DaemonLink {
  /** Rejects with DaemonToolError only. */
  call<M extends MethodName>(method: M, params: MethodParams<M>): Promise<MethodResult<M>>;
  /** Starts connecting in the background; a failure is dropped and the next call tries again. */
  warm(): void;
  /** Closes the socket connection only. The daemon keeps running. */
  close(): Promise<void>;
}

const READ_METHODS: ReadonlySet<MethodName> = new Set(["memory.recall", "memory.context", "memory.history"]);
/** Codes whose message is the daemon's own and holds no memory text (see daemon/errors.ts). */
const DOMAIN_CODES: ReadonlySet<number> = new Set([
  JsonRpcCode.invalidParams,
  JsonRpcCode.notFound,
  JsonRpcCode.conflict,
  JsonRpcCode.refused,
  JsonRpcCode.unavailable,
]);

const UPGRADE_MESSAGE =
  "The running Facta daemon speaks a different protocol version than this facta. Run `facta upgrade`.";

export function describeError(error: unknown, paths: FactaPaths): DaemonToolError {
  if (error instanceof DaemonToolError) return error;
  if (error instanceof DaemonCallError) {
    if (error.code === JsonRpcCode.protocolMismatch) return new DaemonToolError(UPGRADE_MESSAGE, error.code);
    if (DOMAIN_CODES.has(error.code)) return new DaemonToolError(error.message, error.code);
    return new DaemonToolError(`The Facta daemon returned an error. Details are in ${paths.daemonLog}.`, error.code);
  }
  if (error instanceof DaemonUnavailableError || error instanceof SetupRequiredError) return new DaemonToolError(error.message);
  const reason = error instanceof DaemonConnectionError ? "The connection to the Facta daemon failed" : "The Facta daemon could not be reached";
  return new DaemonToolError(`${reason}. Details are in ${paths.daemonLog}.`);
}

export function createDaemonLink(opts: { paths: FactaPaths; ensure: () => Promise<DaemonClient> }): DaemonLink {
  const { paths, ensure } = opts;
  let current: Promise<DaemonClient> | null = null;
  let open: DaemonClient | null = null;
  let shutDown = false;

  function connection(): Promise<DaemonClient> {
    if (current !== null) return current;
    const attempt = ensure().then((client) => {
      if (shutDown) client.close();
      else open = client;
      return client;
    });
    current = attempt;
    attempt.catch(() => {
      if (current === attempt) current = null; // a failed attempt is not cached
    });
    return attempt;
  }

  function drop(client: DaemonClient): void {
    client.close();
    if (open === client) {
      open = null;
      current = null;
    }
  }

  async function usable(): Promise<DaemonClient> {
    const client = await connection();
    if (!client.closed) return client;
    drop(client);
    return connection();
  }

  async function attempt<M extends MethodName>(method: M, params: MethodParams<M>): Promise<MethodResult<M>> {
    const client = await usable();
    try {
      return await client.call(method, params);
    } catch (error) {
      if (!(error instanceof DaemonConnectionError)) throw error;
      drop(client);
      if (!READ_METHODS.has(method)) throw error;
      return (await usable()).call(method, params);
    }
  }

  return {
    async call(method, params) {
      try {
        return await attempt(method, params);
      } catch (error) {
        throw describeError(error, paths);
      }
    },
    warm() {
      connection().catch(() => undefined);
    },
    close() {
      shutDown = true;
      open?.close();
      open = null;
      current = null;
      return Promise.resolve();
    },
  };
}
