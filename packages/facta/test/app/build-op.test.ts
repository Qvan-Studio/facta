import { describe, expect, it } from "vitest";
import { buildOp } from "../../src/app/build-op.ts";
import { encodeHlc } from "../../src/core/hlc.ts";
import { isUuidV7 } from "../../src/core/op/ids.ts";
import { makeDeps, SCOPE } from "./support.ts";

describe("buildOp", () => {
  it("fills opId, hlc and deviceId from the clock and device, and freezes the result", () => {
    const deps = makeDeps();
    const content = { text: "Use pnpm in this repo", scope: SCOPE, kind: "fact", tags: ["a"] } as const;
    const op = buildOp(deps, { type: "remember/v1", createdAt: deps.clock.wallMs(), source: "agent" }, content);
    expect(isUuidV7(op.opId)).toBe(true);
    expect(op.deviceId).toBe(deps.device.deviceId);
    expect(op.hlc).toBe(encodeHlc(deps.clock.last()));
    expect(op.content).toEqual(content);
    expect(Object.isFrozen(op)).toBe(true);
    expect(Object.isFrozen(op.structure)).toBe(true);
    expect(Object.isFrozen(op.content)).toBe(true);
    expect(Object.isFrozen(op.content?.tags)).toBe(true);
    expect(Object.isFrozen(content)).toBe(false);
  });

  it("gives every op its own id and a later HLC", () => {
    const deps = makeDeps();
    const structure = { type: "pin/v1", chain: "x", value: true } as const;
    const a = buildOp(deps, structure, null);
    const b = buildOp(deps, structure, null);
    expect(a.opId).not.toBe(b.opId);
    expect(a.hlc < b.hlc).toBe(true);
    expect(a.content).toBeNull();
  });
});
