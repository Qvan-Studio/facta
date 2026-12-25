import { DeviceCommandError } from "../app/device-errors.ts";
import { AppError, InvalidInputError } from "../app/errors.ts";
import { RelayChangeError } from "../app/sync/relay-origin.ts";
import { TransportError } from "../core/ports/index.ts";
import { JsonRpcCode } from "../ipc/jsonrpc.ts";
import { SyncUnavailableError } from "./sync-errors.ts";

/*
 * Maps what handlers throw to JSON-RPC errors and to HTTP responses. Only fixed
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

const APP_HTTP_STATUS = {
  invalid_input: 400,
  not_found: 404,
  conflict: 409,
  writes_blocked: 409,
} as const;

export interface HttpError {
  status: number;
  code: string;
  message: string;
  /** Safe to log: the error's name and code, never its message. */
  log: MappedError["log"];
}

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
  // Sync's own messages: ours, and they carry no request data.
  const ours = [SyncUnavailableError, TransportError, RelayChangeError, DeviceCommandError];
  if (ours.some((type) => error instanceof type)) {
    const { message } = error as Error;
    return { rpc: { code: JsonRpcCode.refused, message }, log };
  }
  // #17's error, matched by name: the daemon may not import adapters outside wire.ts.
  if (error instanceof NoRepositoryScopeError || (error instanceof Error && error.name === "ModelMissingError")) {
    return { rpc: { code: JsonRpcCode.refused, message: error.message }, log };
  }
  return { rpc: { code: JsonRpcCode.internalError, message: "Internal error" }, log };
}

/** The HTTP counterpart of `toRpcError`: the same refusals, with a status and a code string. */
export function toHttpError(error: unknown): HttpError {
  const log = logFields(error);
  if (error instanceof AppError) {
    return { status: APP_HTTP_STATUS[error.code], code: error.code, message: error.message, log };
  }
  if (error instanceof NoRepositoryScopeError || (error instanceof Error && error.name === "ModelMissingError")) {
    return { status: 409, code: "refused", message: error.message, log };
  }
  return { status: 500, code: "internal", message: "Internal error", log };
}
