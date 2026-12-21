import { z } from "zod";

/** Error codes the daemon uses (issue #20, "Socket protocol"). */
export const JsonRpcCode = {
  parseError: -32700,
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
  internalError: -32603,
  unauthenticated: -32000,
  protocolMismatch: -32001,
  notFound: -32002,
  conflict: -32003,
  refused: -32004,
  unavailable: -32005,
} as const;

export type JsonRpcId = number | string;

const IdSchema = z.union([z.number(), z.string()]);

const RequestSchema = z.object({
  jsonrpc: z.literal("2.0"),
  id: IdSchema.optional(),
  method: z.string().min(1).max(128),
  params: z.union([z.record(z.string(), z.unknown()), z.array(z.unknown())]).optional(),
});

export type ParsedLine =
  | { readonly kind: "request"; readonly id: JsonRpcId; readonly method: string; readonly params: unknown }
  | { readonly kind: "notification" }
  | { readonly kind: "error"; readonly id: JsonRpcId | null; readonly code: number };

function usableId(value: unknown): JsonRpcId | null {
  const id = IdSchema.safeParse(value);
  return id.success ? id.data : null;
}

/** One frame in, one decision out. Never throws and never echoes the input. */
export function parseRequestLine(line: string): ParsedLine {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return { kind: "error", id: null, code: JsonRpcCode.parseError };
  }
  const parsed = RequestSchema.safeParse(value);
  if (!parsed.success) {
    const raw = typeof value === "object" && value !== null && !Array.isArray(value) ? (value as { id?: unknown }) : {};
    return { kind: "error", id: usableId(raw.id), code: JsonRpcCode.invalidRequest };
  }
  const { id, method, params } = parsed.data;
  return id === undefined ? { kind: "notification" } : { kind: "request", id, method, params };
}

const ErrorBodySchema = z.object({ code: z.number().int(), message: z.string(), data: z.unknown().optional() });

export const JsonRpcResponseSchema = z.union([
  z.object({ jsonrpc: z.literal("2.0"), id: IdSchema.nullable(), result: z.unknown() }),
  z.object({ jsonrpc: z.literal("2.0"), id: IdSchema.nullable(), error: ErrorBodySchema }),
]);
export type JsonRpcResponse = z.infer<typeof JsonRpcResponseSchema>;

export function resultResponse(id: JsonRpcId | null, result: unknown): JsonRpcResponse {
  return { jsonrpc: "2.0", id, result };
}

export function errorResponse(id: JsonRpcId | null, code: number, message: string, data?: unknown): JsonRpcResponse {
  const error = data === undefined ? { code, message } : { code, message, data };
  return { jsonrpc: "2.0", id, error };
}
