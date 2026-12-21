import { describe, expect, it } from "vitest";
import { ClockAheadError } from "../../src/core/ports/clock.ts";
import { ConflictError, InvalidInputError, NotFoundError, WritesBlockedError } from "../../src/app/errors.ts";
import { NoRepositoryScopeError, toRpcError } from "../../src/daemon/errors.ts";

describe("toRpcError", () => {
  it("maps AppError codes to JSON-RPC codes", () => {
    expect(toRpcError(new InvalidInputError("tags.0", "Invalid tags.0 (too_big)")).rpc).toEqual({
      code: -32602,
      message: "Invalid tags.0 (too_big)",
      data: { paths: ["tags.0"] },
    });
    expect(toRpcError(new NotFoundError("abc")).rpc.code).toBe(-32002);
    expect(toRpcError(new ConflictError()).rpc.code).toBe(-32003);
    const blocked = toRpcError(new WritesBlockedError(new ClockAheadError(400_000))).rpc;
    expect(blocked.code).toBe(-32004);
    expect(blocked.message).toContain("facta device reset");
  });

  it("maps the missing-repository refusal and a missing model to -32004", () => {
    const refused = toRpcError(new NoRepositoryScopeError()).rpc;
    expect(refused.code).toBe(-32004);
    expect(refused.message).toContain('Use scope "global"');
    const model = new Error("The embedding model is not installed ... run init");
    model.name = "ModelMissingError";
    expect(toRpcError(model).rpc).toMatchObject({ code: -32004, message: model.message });
  });

  it("hides everything else behind a generic message and logs only name and code", () => {
    const secret = new Error("Use pnpm in this repo");
    Object.assign(secret, { code: "SQLITE_BUSY" });
    const out = toRpcError(secret);
    expect(out.rpc).toEqual({ code: -32603, message: "Internal error" });
    expect(out.log).toEqual({ errName: "Error", errCode: "SQLITE_BUSY" });
    expect(JSON.stringify(out)).not.toContain("pnpm");
    expect(toRpcError("not an error").rpc.code).toBe(-32603);
  });
});
