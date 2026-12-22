import { describe, expect, it } from "vitest";
import {
  JsonRpcCode,
  errorResponse,
  parseRequestLine,
  JsonRpcResponseSchema,
  resultResponse,
} from "../../src/ipc/jsonrpc.ts";

describe("parseRequestLine", () => {
  it("parses a request with a numeric or string id", () => {
    expect(parseRequestLine('{"jsonrpc":"2.0","id":1,"method":"hello","params":{"a":1}}')).toEqual({
      kind: "request",
      id: 1,
      method: "hello",
      params: { a: 1 },
    });
    expect(parseRequestLine('{"jsonrpc":"2.0","id":"x","method":"daemon.status"}')).toEqual({
      kind: "request",
      id: "x",
      method: "daemon.status",
      params: undefined,
    });
  });

  it("treats a message without an id as a notification", () => {
    expect(parseRequestLine('{"jsonrpc":"2.0","method":"note"}')).toEqual({ kind: "notification" });
  });

  it("reports a parse error with a null id for non-JSON", () => {
    expect(parseRequestLine("{nope")).toEqual({ kind: "error", id: null, code: JsonRpcCode.parseError });
  });

  it("reports an invalid request, keeping the id when it is usable", () => {
    expect(parseRequestLine('{"jsonrpc":"1.0","id":4,"method":"x"}')).toEqual({
      kind: "error",
      id: 4,
      code: JsonRpcCode.invalidRequest,
    });
    expect(parseRequestLine('{"jsonrpc":"2.0","id":{},"method":"x"}')).toEqual({
      kind: "error",
      id: null,
      code: JsonRpcCode.invalidRequest,
    });
    expect(parseRequestLine("[1,2]")).toEqual({ kind: "error", id: null, code: JsonRpcCode.invalidRequest });
    expect(parseRequestLine('{"jsonrpc":"2.0","id":1,"method":"x","params":5}')).toMatchObject({ kind: "error" });
  });
});

describe("responses", () => {
  it("builds result and error responses the response schema accepts", () => {
    const ok = resultResponse(3, { ok: true });
    const bad = errorResponse(3, JsonRpcCode.refused, "no", { why: "x" });
    expect(JsonRpcResponseSchema.parse(ok)).toEqual({ jsonrpc: "2.0", id: 3, result: { ok: true } });
    expect(JsonRpcResponseSchema.parse(bad)).toEqual({
      jsonrpc: "2.0",
      id: 3,
      error: { code: -32004, message: "no", data: { why: "x" } },
    });
  });

  it("has the spec's code numbers", () => {
    expect(JsonRpcCode).toMatchObject({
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
    });
  });
});
