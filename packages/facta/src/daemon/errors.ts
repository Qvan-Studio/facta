import { AppError, InvalidInputError } from "../app/errors.ts";
import { JsonRpcCode } from "../ipc/jsonrpc.ts";

/*
 * Maps what handlers throw to JSON-RPC errors. HTTP status mapping is added by #21. Only fixed
 * messages and service messages (which never contain memory text) reach the client.
 */

export interface RpcError {
  code: number;
  message: string;
  data?: { paths: string[] };
}

export interface MappedError {
  rpc: RpcError;
  /** Safe to log: the error's name and code, never its message. */
  log: { errName: string; errCode?: string };
}

/** The request needs a repository scope but its `cwd` is not inside a git repository with a remote. */
export class NoRepositoryScopeError extends Error {
  constructor() {
    super(
      'This directory is not inside a git repository with a remote, so there is no repository scope. Use scope "global", or run from inside the repository.',
    );
    this.name = "NoRepositoryScopeError";
  }
}

const APP_CODES = {
  invalid_input: JsonRpcCode.invalidParams,
  not_found: JsonRpcCode.notFound,
  conflict: JsonRpcCode.conflict,
  writes_blocked: JsonRpcCode.refused,
} as const;

function logFields(error: unknown): MappedError["log"] {
  if (!(error instanceof Error)) return { errName: "unknown" };
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" ? { errName: error.name, errCode: code } : { errName: error.name };
}

export function toRpcError(error: unknown): MappedError {
  const log = logFields(error);
  if (error instanceof AppError) {
    const rpc: RpcError = { code: APP_CODES[error.code], message: error.message };
    if (error instanceof InvalidInputError) rpc.data = { paths: [error.field] };
    return { rpc, log };
  }
  // #17's error, matched by name: the daemon may not import adapters outside wire.ts.
  if (error instanceof NoRepositoryScopeError || (error instanceof Error && error.name === "ModelMissingError")) {
    return { rpc: { code: JsonRpcCode.refused, message: error.message }, log };
  }
  return { rpc: { code: JsonRpcCode.internalError, message: "Internal error" }, log };
}
