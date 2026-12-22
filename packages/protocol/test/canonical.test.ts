import { describe, expect, it } from "vitest";
import { canonicalBytes, canonicalize, CanonicalizationError } from "../src/canonical.ts";
import { fromHex, toHex } from "../src/encoding.ts";
import { loadGolden } from "../src/testing/index.ts";

/*
 * Every expected value in this file is copied from RFC 8785 (sections 3.2.2 to 3.2.4, Appendix B),
 * never taken from this package's own output.
 */

// RFC 8785 section 3.2.2: the sample as parsed, before canonicalization.
const RFC_SAMPLE_JSON =
  String.raw`{"numbers":[333333333.33333329,1E30,4.50,2e-3,0.000000000000000000000000001],` +
  String.raw`"string":"\u20ac$\u000F\u000aA'\u0042\u0022\u005c\\\"\/","literals":[null,true,false]}`;

// RFC 8785 section 3.2.3: the canonical text (the RFC wraps it for display only).
const RFC_SAMPLE_CANONICAL =
  String.raw`{"literals":[null,true,false],"numbers":[333333333.3333333,1e+30,4.5,0.002,1e-27],` +
  String.raw`"string":"€$\u000f\nA'B\"\\\\\"/"}`;

// RFC 8785 section 3.2.4: the same text as UTF-8 bytes.
const RFC_SAMPLE_HEX = [
  "7b 22 6c 69 74 65 72 61 6c 73 22 3a 5b 6e 75 6c 6c 2c 74 72",
  "75 65 2c 66 61 6c 73 65 5d 2c 22 6e 75 6d 62 65 72 73 22 3a",
  "5b 33 33 33 33 33 33 33 33 33 2e 33 33 33 33 33 33 33 2c 31",
  "65 2b 33 30 2c 34 2e 35 2c 30 2e 30 30 32 2c 31 65 2d 32 37",
  "5d 2c 22 73 74 72 69 6e 67 22 3a 22 e2 82 ac 24 5c 75 30 30",
  "30 66 5c 6e 41 27 42 5c 22 5c 5c 5c 5c 5c 22 2f 22 7d",
]
  .join(" ")
  .replaceAll(" ", "");

// RFC 8785 Appendix B, Table 1: [IEEE 754 bits, JSON text]. NaN and Infinity are separate.
const APPENDIX_B: readonly (readonly [string, string])[] = [
  ["0000000000000000", "0"],
  ["8000000000000000", "0"],
  ["0000000000000001", "5e-324"],
  ["8000000000000001", "-5e-324"],
  ["7fefffffffffffff", "1.7976931348623157e+308"],
  ["ffefffffffffffff", "-1.7976931348623157e+308"],
  ["4340000000000000", "9007199254740992"],
  ["c340000000000000", "-9007199254740992"],
  ["4430000000000000", "295147905179352830000"],
  ["44b52d02c7e14af5", "9.999999999999997e+22"],
  ["44b52d02c7e14af6", "1e+23"],
  ["44b52d02c7e14af7", "1.0000000000000001e+23"],
  ["444b1ae4d6e2ef4e", "999999999999999700000"],
  ["444b1ae4d6e2ef4f", "999999999999999900000"],
  ["444b1ae4d6e2ef50", "1e+21"],
  ["3eb0c6f7a0b5ed8c", "9.999999999999997e-7"],
  ["3eb0c6f7a0b5ed8d", "0.000001"],
  ["41b3de4355555553", "333333333.3333332"],
  ["41b3de4355555554", "333333333.33333325"],
  ["41b3de4355555555", "333333333.3333333"],
  ["41b3de4355555556", "333333333.3333334"],
  ["41b3de4355555557", "333333333.33333343"],
  ["becbf647612f3696", "-0.0000033333333333333333"],
  ["43143ff3c1cb0959", "1424953923781206.2"],
];

function doubleFromBits(hex: string): number {
  return new DataView(fromHex(hex).buffer).getFloat64(0);
}

function codeOf(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (error) {
    if (error instanceof CanonicalizationError) return error.code;
    throw error;
  }
  return undefined;
}

describe("RFC 8785 examples", () => {
  it("canonicalizes the section 3.2.2 sample to the section 3.2.3 text", () => {
    expect(canonicalize(JSON.parse(RFC_SAMPLE_JSON))).toBe(RFC_SAMPLE_CANONICAL);
  });

  it("encodes the sample to the section 3.2.4 bytes", () => {
    expect(toHex(canonicalBytes(JSON.parse(RFC_SAMPLE_JSON)))).toBe(RFC_SAMPLE_HEX);
  });

  it.each(APPENDIX_B)("serializes IEEE 754 %s as %s", (bits, expected) => {
    expect(canonicalize(doubleFromBits(bits))).toBe(expected);
  });

  it("rejects the Appendix B NaN and Infinity rows", () => {
    expect(codeOf(() => canonicalize(doubleFromBits("7fffffffffffffff")))).toBe("non-finite-number");
    expect(codeOf(() => canonicalize(doubleFromBits("7ff0000000000000")))).toBe("non-finite-number");
  });

  it("sorts property names by UTF-16 code units (section 3.2.3 test data)", () => {
    const input = JSON.parse(
      String.raw`{"\u20ac":"Euro Sign","\r":"Carriage Return","\ufb33":"Hebrew Letter Dalet With Dagesh",` +
        String.raw`"1":"One","\ud83d\ude00":"Emoji: Grinning Face","\u0080":"Control",` +
        String.raw`"\u00f6":"Latin Small Letter O With Diaeresis"}`,
    ) as Record<string, string>;
    const text = canonicalize(input);
    const order = [
      "Carriage Return",
      "One",
      "Control",
      "Latin Small Letter O With Diaeresis",
      "Euro Sign",
      "Emoji: Grinning Face",
      "Hebrew Letter Dalet With Dagesh",
    ];
    const positions = order.map((value) => text.indexOf(value));
    expect(positions.every((p) => p >= 0)).toBe(true);
    expect([...positions].sort((a, b) => a - b)).toEqual(positions);
  });
});

describe("canonicalize beyond the RFC examples", () => {
  it("serializes primitives, nesting and array order", () => {
    expect(canonicalize(null)).toBe("null");
    expect(canonicalize([true, false, "x", [], {}])).toBe('[true,false,"x",[],{}]');
    expect(canonicalize({ b: [3, 1, 2], a: { d: 1, c: 2 } })).toBe('{"a":{"c":2,"d":1},"b":[3,1,2]}');
  });

  it("accepts null-prototype objects", () => {
    expect(canonicalize(Object.assign(Object.create(null), { b: 1, a: 2 }))).toBe('{"a":2,"b":1}');
  });

  it("escapes control characters in lower-case hex and keeps other text as is", () => {
    expect(canonicalize("\u0000\u0008\u0009\u000a\u000c\u000d\u001f\u007f")).toBe('"\\u0000\\b\\t\\n\\f\\r\\u001f\u007f"');
    expect(canonicalize("😀")).toBe('"😀"');
  });

  it("accepts well-formed surrogate pairs in keys and values", () => {
    expect(canonicalize({ "😀": "😀" })).toBe('{"😀":"😀"}');
  });
});

describe("canonicalize errors", () => {
  const cases: readonly [string, unknown, string][] = [
    ["a lone high surrogate", "a\ud800b", "lone-surrogate"],
    ["a lone low surrogate", "\udc00", "lone-surrogate"],
    ["a lone surrogate in a key", { "\ud800": 1 }, "lone-surrogate"],
    ["NaN", Number.NaN, "non-finite-number"],
    ["Infinity", Number.POSITIVE_INFINITY, "non-finite-number"],
    ["-Infinity", Number.NEGATIVE_INFINITY, "non-finite-number"],
    ["undefined", undefined, "unsupported-type"],
    ["an undefined property value", { a: undefined }, "unsupported-type"],
    ["a function", () => 1, "unsupported-type"],
    ["a bigint", 1n, "unsupported-type"],
    ["a symbol", Symbol("s"), "unsupported-type"],
    ["a Date", new Date(0), "unsupported-type"],
    ["a Map", new Map(), "unsupported-type"],
    ["a class instance", new (class Foo {})(), "unsupported-type"],
    ["a sparse array", [1, , 3], "unsupported-type"], // eslint-disable-line no-sparse-arrays
    ["a nested NaN", { a: [1, Number.NaN] }, "non-finite-number"],
  ];

  it.each(cases)("throws CanonicalizationError for %s", (_name, value, code) => {
    expect(codeOf(() => canonicalize(value))).toBe(code);
  });
});

interface GoldenCanonical {
  readonly cases: { name: string; input: unknown; expected: string }[];
  readonly numbers: { name: string; ieeeHex: string; expected: string }[];
  readonly invalid: { name: string; kind: string }[];
}
const golden = loadGolden("canonical") as GoldenCanonical;

const INVALID_VALUES: Readonly<Record<string, () => unknown>> = {
  "lone-high-surrogate": () => "\ud800",
  "lone-low-surrogate": () => "\udc00",
  nan: () => Number.NaN,
  infinity: () => Number.POSITIVE_INFINITY,
  "negative-infinity": () => Number.NEGATIVE_INFINITY,
  undefined: () => undefined,
  function: () => () => 1,
  bigint: () => 1n,
  symbol: () => Symbol("s"),
  date: () => new Date(0),
  map: () => new Map(),
  "class-instance": () => new (class Foo {})(),
};

describe("golden canonical.json", () => {
  it.each(golden.cases)("case $name", ({ input, expected }) => {
    expect(canonicalize(input)).toBe(expected);
  });

  it("holds the RFC 8785 section 3.2.2 sample with the section 3.2.3 text", () => {
    expect(golden.cases.find((c) => c.name === "rfc8785-3.2.2-sample")?.expected).toBe(RFC_SAMPLE_CANONICAL);
  });

  it.each(golden.numbers)("number $name", ({ ieeeHex, expected }) => {
    expect(canonicalize(doubleFromBits(ieeeHex))).toBe(expected);
  });

  it("covers every Appendix B row this test file checks inline", () => {
    expect(golden.numbers.map((n) => [n.ieeeHex, n.expected])).toEqual(APPENDIX_B.map(([bits, text]) => [bits, text]));
  });

  it.each(golden.invalid)("invalid $kind throws CanonicalizationError", ({ kind }) => {
    const build = INVALID_VALUES[kind];
    expect(build, `no builder for ${kind}`).toBeDefined();
    expect(() => canonicalize(build?.())).toThrow(CanonicalizationError);
  });
});
