import { canonicalize } from "../src/canonical.ts";

/*
 * canonical.json. The expected strings for the RFC 8785 cases are copied from the RFC text, not
 * produced by canonicalize(); the generator throws if the encoder disagrees. Other cases are
 * written by hand too, so a bug in the encoder cannot hide in the file.
 */

const RFC_INPUT = {
  numbers: [333333333.33333329, 1e30, 4.5, 2e-3, 1e-27],
  string: "\u20ac$\u000f\u000aA'B\"\\\\\"/",
  literals: [null, true, false],
};
// Bun's String.raw rewrites non-ASCII source characters as escapes, so the euro sign is joined in.
const RFC_EXPECTED =
  String.raw`{"literals":[null,true,false],"numbers":[333333333.3333333,1e+30,4.5,0.002,1e-27],"string":"` +
  "\u20ac" +
  String.raw`$\u000f\nA'B\"\\\\\"/"}`;

const SORT_INPUT = {
  "\u20ac": "Euro Sign",
  "\r": "Carriage Return",
  "\ufb33": "Hebrew Letter Dalet With Dagesh",
  "1": "One",
  "\ud83d\ude00": "Emoji: Grinning Face",
  "\u0080": "Control",
  "\u00f6": "Latin Small Letter O With Diaeresis",
};
const SORT_EXPECTED =
  String.raw`{"\r":"Carriage Return","1":"One","` +
  "\u0080" +
  String.raw`":"Control","` +
  "\u00f6" +
  String.raw`":"Latin Small Letter O With Diaeresis","` +
  "\u20ac" +
  String.raw`":"Euro Sign","` +
  "\ud83d\ude00" +
  String.raw`":"Emoji: Grinning Face","` +
  "\ufb33" +
  String.raw`":"Hebrew Letter Dalet With Dagesh"}`;

const CASES: readonly { name: string; input: unknown; expected: string }[] = [
  { name: "rfc8785-3.2.2-sample", input: RFC_INPUT, expected: RFC_EXPECTED },
  { name: "rfc8785-3.2.3-key-sort", input: SORT_INPUT, expected: SORT_EXPECTED },
  { name: "empty-object", input: {}, expected: "{}" },
  { name: "empty-array", input: [], expected: "[]" },
  { name: "nested-sort", input: { b: { z: 1, y: [{ d: 1, c: 2 }] }, a: null }, expected: '{"a":null,"b":{"y":[{"c":2,"d":1}],"z":1}}' },
  { name: "array-order-kept", input: [3, 1, 2], expected: "[3,1,2]" },
  { name: "control-escapes", input: "\u0000\b\t\n\f\r\u001f\"\\/", expected: String.raw`"\u0000\b\t\n\f\r\u001f\"\\/"` },
  { name: "integers", input: [0, -1, 300000], expected: "[0,-1,300000]" },
];

/** [IEEE 754 bits, JSON text] from RFC 8785 Appendix B, Table 1 (NaN and Infinity rows omitted). */
const NUMBERS: readonly (readonly [string, string, string])[] = [
  ["zero", "0000000000000000", "0"],
  ["minus-zero", "8000000000000000", "0"],
  ["min-pos", "0000000000000001", "5e-324"],
  ["min-neg", "8000000000000001", "-5e-324"],
  ["max-pos", "7fefffffffffffff", "1.7976931348623157e+308"],
  ["max-neg", "ffefffffffffffff", "-1.7976931348623157e+308"],
  ["max-pos-int", "4340000000000000", "9007199254740992"],
  ["max-neg-int", "c340000000000000", "-9007199254740992"],
  ["2-pow-68", "4430000000000000", "295147905179352830000"],
  ["9.999999999999997e+22", "44b52d02c7e14af5", "9.999999999999997e+22"],
  ["1e+23", "44b52d02c7e14af6", "1e+23"],
  ["1.0000000000000001e+23", "44b52d02c7e14af7", "1.0000000000000001e+23"],
  ["999999999999999700000", "444b1ae4d6e2ef4e", "999999999999999700000"],
  ["999999999999999900000", "444b1ae4d6e2ef4f", "999999999999999900000"],
  ["1e+21", "444b1ae4d6e2ef50", "1e+21"],
  ["9.999999999999997e-7", "3eb0c6f7a0b5ed8c", "9.999999999999997e-7"],
  ["0.000001", "3eb0c6f7a0b5ed8d", "0.000001"],
  ["333333333.3333332", "41b3de4355555553", "333333333.3333332"],
  ["333333333.33333325", "41b3de4355555554", "333333333.33333325"],
  ["333333333.3333333", "41b3de4355555555", "333333333.3333333"],
  ["333333333.3333334", "41b3de4355555556", "333333333.3333334"],
  ["333333333.33333343", "41b3de4355555557", "333333333.33333343"],
  ["-0.0000033333333333333333", "becbf647612f3696", "-0.0000033333333333333333"],
  ["round-to-even", "43143ff3c1cb0959", "1424953923781206.2"],
];

/** Inputs JSON cannot hold; the test builds each value from its kind and expects an error. */
const INVALID_KINDS = [
  "lone-high-surrogate",
  "lone-low-surrogate",
  "nan",
  "infinity",
  "negative-infinity",
  "undefined",
  "function",
  "bigint",
  "symbol",
  "date",
  "map",
  "class-instance",
] as const;

export function goldenCanonical(): unknown {
  for (const c of CASES) {
    if (canonicalize(c.input) !== c.expected) throw new Error(`canonical case disagrees with the encoder: ${c.name}`);
  }
  return {
    cases: CASES,
    numbers: NUMBERS.map(([name, ieeeHex, expected]) => ({ name, ieeeHex, expected })),
    invalid: INVALID_KINDS.map((kind) => ({ name: kind, kind })),
  };
}
