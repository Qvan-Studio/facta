import * as fc from "fast-check";
import { beforeEach, describe, expect, expectTypeOf, it } from "vitest";
import type { z } from "zod";
import {
  memoryContentSchema,
  opToParts,
  parseOpParts,
  structureSchema,
  type ParseOpPartsResult,
} from "../../../src/core/op/schemas.ts";
import {
  isGroupOp,
  isMemoryOp,
  opSigner,
  type MemoryContent,
  type Op,
  type OpType,
  type Structure,
} from "../../../src/core/op/types.ts";
import {
  deviceAdd,
  deviceRemove,
  expire,
  forget,
  groupSetting,
  hlcAt,
  keyEpoch,
  pin,
  recoveryRotate,
  remember,
  resetOpBuilders,
  revise,
  supersede,
  testDeviceId,
  touch,
  trim,
} from "../../support/ops.ts";

const ID = "017f22e2-79b0-7001-8203-040506070809";
const OTHER = "017f22e2-79b0-7002-8203-040506070809";
const dev = testDeviceId("subject");
const META = { opId: ID, hlc: hlcAt(1_800_000_000_000), deviceId: testDeviceId("dev-a") };

beforeEach(resetOpBuilders);

/** One valid op per type, built by the shared test builders. */
function allOps(): Op[] {
  return [
    remember(),
    revise(ID),
    supersede(ID, OTHER),
    forget(ID, [ID, OTHER]),
    pin(ID, true),
    touch(ID, "surfaced"),
    expire(ID, 1_700_000_000_000),
    groupSetting("trim"),
    trim(ID),
    deviceAdd(dev, { signer: testDeviceId("recovery") }),
    deviceRemove(dev),
    keyEpoch([dev, testDeviceId("other")]),
    recoveryRotate(dev),
  ];
}

const ofJson = (value: unknown): unknown => JSON.parse(JSON.stringify(value));

function parseStructure(structure: unknown, content: unknown = null): ParseOpPartsResult {
  return parseOpParts(META, ofJson(structure), ofJson(content));
}

function expectError(result: ParseOpPartsResult, error: string): void {
  expect(result.ok).toBe(false);
  if (!result.ok) expect(result.error).toBe(error);
}

describe("round trip", () => {
  it("covers all 13 op types", () => {
    const types = allOps().map((op) => op.structure.type);
    expect(new Set(types).size).toBe(13);
    expect(new Set(types)).toEqual(new Set(structureSchema.options.map((o) => o.shape.type.value)));
  });

  it("round-trips every builder output through opToParts, JSON and parseOpParts", () => {
    for (const op of allOps()) {
      const parts = opToParts(op);
      const result = parseOpParts(
        {
          opId: op.opId,
          hlc: op.hlc,
          deviceId: op.deviceId,
          ...(op.signerKey === undefined ? {} : { signerKey: op.signerKey }),
        },
        ofJson(parts.structure),
        ofJson(parts.content),
      );
      expect(result).toEqual({ ok: true, op });
    }
  });

  it("round-trips content with and without origin, and keeps absent keys absent", () => {
    const plain = remember();
    const withOrigin = remember({ origin: { agent: "claude-code", sessionId: "s-1" }, tags: ["a", "b-1"] });
    const agentOnly = remember({ origin: { agent: "codex" } });
    for (const op of [plain, withOrigin, agentOnly]) {
      const parts = opToParts(op);
      const result = parseOpParts(META, ofJson(parts.structure), ofJson(parts.content));
      if (!result.ok) throw new Error(result.detail);
      expect(result.op.content).toEqual(op.content);
    }
    expect("origin" in (plain.content as MemoryContent)).toBe(false);
  });

  it("accepts null content for a memory op (dropped or gone)", () => {
    const result = parseStructure(remember().structure, null);
    expect(result).toMatchObject({ ok: true, op: { content: null } });
  });

  it("builds the op without a signerKey key when none is given, and with it when given", () => {
    const bare = parseOpParts(META, ofJson(trim(ID).structure), null);
    if (!bare.ok) throw new Error(bare.detail);
    expect("signerKey" in bare.op).toBe(false);
    const signed = parseOpParts({ ...META, signerKey: dev }, ofJson(trim(ID).structure), null);
    if (!signed.ok) throw new Error(signed.detail);
    expect(signed.op.signerKey).toBe(dev);
  });
});

describe("parseOpParts", () => {
  it("returns unsupported-type for known-future and unknown type strings, never a throw", () => {
    for (const type of ["propose/v1", "remember/v2", "remember/v0", "", "constructor", "__proto__", "toString", "hasOwnProperty"]) {
      expectError(parseStructure({ type }), "unsupported-type");
    }
  });

  it("is not fooled by a type string that names an inherited Object property", () => {
    const result = parseOpParts(META, JSON.parse('{"__proto__": {"type": "remember/v1"}}'), null);
    expectError(result, "invalid-structure");
  });

  it("returns invalid-structure for a missing or non-string type and non-object structures", () => {
    for (const structure of [{}, { type: 1 }, { type: null }, { type: ["remember/v1"] }, null, [], "remember/v1", 7, true]) {
      expectError(parseStructure(structure), "invalid-structure");
    }
  });

  it("returns invalid-structure for a supported type with a bad body", () => {
    expectError(parseStructure({ ...remember().structure, createdAt: -1 }), "invalid-structure");
    expectError(parseStructure({ ...remember().structure, extra: 1 }), "invalid-structure");
  });

  it("rejects non-null content for a non-memory op type", () => {
    for (const op of allOps().filter((o) => !isMemoryOp(o))) {
      expectError(parseStructure(op.structure, remember().content), "invalid-content");
    }
  });

  it("rejects invalid content for a memory op, and non-object content", () => {
    expectError(parseStructure(remember().structure, { text: "" }), "invalid-content");
    for (const content of [1, "x", [], true]) expectError(parseStructure(remember().structure, content), "invalid-content");
  });

  it("never throws, whatever JSON it is given (property)", async () => {
    await fc.assert(
      fc.property(fc.jsonValue(), fc.jsonValue(), (structure, content) => {
        expect(() => parseOpParts(META, structure, content)).not.toThrow();
      }),
      { numRuns: 2_000 },
    );
    await fc.assert(
      fc.property(fc.constantFrom(...allOps()), fc.jsonValue(), (op, content) => {
        expect(() => parseOpParts(META, ofJson(op.structure), content)).not.toThrow();
      }),
      { numRuns: 500 },
    );
  });

  it("returns an error, not a throw, for malformed elements inside arrays", () => {
    const epoch = keyEpoch([dev]).structure;
    const forgetOne = forget(ID, [ID]).structure;
    const memory = remember();
    for (const bad of [null, 1, "x", [], {}, { recipient: null }]) {
      expectError(parseStructure({ ...epoch, wrappedKeys: [bad] }), "invalid-structure");
      expectError(parseStructure({ ...epoch, wrappedKeys: [bad, bad] }), "invalid-structure");
      expectError(parseStructure({ ...forgetOne, versions: [bad, bad] }), "invalid-structure");
    }
    for (const bad of [null, 1, "", [], {}]) {
      expectError(parseStructure(memory.structure, { ...memory.content, tags: [bad, bad] }), "invalid-content");
    }
  });

  it("returns an op that shares no mutable object with its input", () => {
    const structure = ofJson(forget(ID, [ID, OTHER]).structure) as { versions: string[] };
    const content = ofJson(remember({ tags: ["a"], origin: { agent: "x" } }).content) as { tags: string[]; origin: object };
    const forgetResult = parseOpParts(META, structure, null);
    const rememberResult = parseOpParts(META, ofJson(remember().structure), content);
    if (!forgetResult.ok || !rememberResult.ok) throw new Error("expected ok");
    const forgetStructure = forgetResult.op.structure as { versions: readonly string[] };
    expect(forgetResult.op.structure).not.toBe(structure);
    expect(forgetStructure.versions).not.toBe(structure.versions);
    expect(rememberResult.op.content).not.toBe(content);
    expect(rememberResult.op.content?.tags).not.toBe(content.tags);
    expect(rememberResult.op.content?.origin).not.toBe(content.origin);
    // mutating the input afterwards must not reach the op
    structure.versions.push("tampered");
    content.tags.push("tampered");
    expect(forgetStructure.versions).toEqual([ID, OTHER]);
    expect(rememberResult.op.content?.tags).toEqual(["a"]);
  });

  it("does not mutate its input", () => {
    const structure = Object.freeze(ofJson(forget(ID, [ID]).structure) as object);
    expect(() => parseOpParts(META, structure, null)).not.toThrow();
  });
});

describe("opToParts", () => {
  it("returns new objects, so mutating them cannot reach the op", () => {
    const op = remember({ tags: ["a"], origin: { agent: "x" } });
    const parts = opToParts(op);
    expect(parts.structure).toEqual(op.structure);
    expect(parts.structure).not.toBe(op.structure);
    expect(parts.content).not.toBe(op.content);
    expect(parts.content?.tags).not.toBe(op.content?.tags);
    expect(opToParts(trim(ID)).content).toBeNull();
  });
});

describe("opSigner and op predicates", () => {
  it("returns signerKey when present, else the author", () => {
    expect(opSigner(deviceAdd(dev, { signer: testDeviceId("recovery") }))).toBe(testDeviceId("recovery"));
    expect(opSigner(remember())).toBe(testDeviceId("dev-a"));
  });

  it("classifies memory ops and group ops", () => {
    const flags = allOps().map((op) => [op.structure.type, isMemoryOp(op), isGroupOp(op)] as const);
    expect(flags.filter(([, m]) => m).map(([t]) => t)).toEqual(["remember/v1", "revise/v1"]);
    expect(flags.filter(([, , g]) => g).map(([t]) => t)).toEqual([
      "group-setting/v1",
      "device-add/v1",
      "device-remove/v1",
      "key-epoch/v1",
      "recovery-rotate/v1",
    ]);
  });
});

// vitest does not type-check: these are enforced by `bun run typecheck` (test/tsconfig.json
// includes this file), not by `bun run test`.
describe("hand-written types equal the zod schemas", () => {
  it("Structure and z.infer<typeof structureSchema> are mutually assignable", () => {
    type Inferred = z.infer<typeof structureSchema>;
    expectTypeOf<Inferred>().toExtend<Structure>();
    expectTypeOf<Structure>().toExtend<Inferred>();
    expectTypeOf<Inferred["type"]>().toEqualTypeOf<OpType>();
  });

  it("MemoryContent and z.infer<typeof memoryContentSchema> are mutually assignable", () => {
    type Inferred = z.infer<typeof memoryContentSchema>;
    expectTypeOf<Inferred>().toExtend<MemoryContent>();
    expectTypeOf<MemoryContent>().toExtend<Inferred>();
  });
});
