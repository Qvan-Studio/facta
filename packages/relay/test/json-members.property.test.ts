/* The scanner against JSON.parse: on anything both accept, they read the same members. */
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { findMembers } from "../src/json-members.ts";

const WANTED = ["manifest", "signature"] as const;

const name = fc.oneof(fc.constantFrom(...WANTED, "bundle", 'a"}', "\\", "é"), fc.string({ unit: "binary", maxLength: 6 }));
const topLevel = fc.dictionary(name, fc.jsonValue({ stringUnit: "binary", maxDepth: 4 }), { maxKeys: 6 });
const indent = fc.constantFrom(0, 1, "\t");
const slice = fc.integer({ min: 1, max: 40 });

/** Objects and arrays inside one another. */
function depthOf(value: unknown): number {
  if (typeof value !== "object" || value === null) return 0;
  return 1 + Math.max(0, ...Object.values(value).map(depthOf));
}

const escapeAll = (text: string): string =>
  Array.from({ length: text.length }, (_, i) => `\\u${text.charCodeAt(i).toString(16).padStart(4, "0")}`).join("");

async function scanned(bytes: Buffer, sliceBytes: number) {
  const found = await findMembers(bytes, WANTED, sliceBytes);
  return WANTED.map((wanted) => {
    const member = found.get(wanted);
    if (member === undefined) return undefined;
    return { value: JSON.parse(bytes.toString("utf8", member.start, member.end)) as unknown, depth: member.depth };
  });
}

const expected = (object: Record<string, unknown>) =>
  WANTED.map((wanted) =>
    Object.hasOwn(object, wanted) ? { value: object[wanted], depth: depthOf(object[wanted]) } : undefined,
  );

describe("findMembers", () => {
  it("reads what JSON.parse reads, however the names are written", async () => {
    await fc.assert(
      fc.asyncProperty(topLevel, indent, slice, fc.boolean(), async (object, spaces, sliceBytes, escaped) => {
        let text = JSON.stringify(object, null, spaces);
        for (const wanted of escaped ? WANTED : []) text = text.replace(`"${wanted}":`, `"${escapeAll(wanted)}":`);
        const bytes = Buffer.from(text);
        expect(await scanned(bytes, sliceBytes)).toEqual(expected(JSON.parse(text) as Record<string, unknown>));
      }),
      { numRuns: 500 },
    );
  });

  // A damaged body that JSON.parse still takes must not read differently, unless it is refused.
  it("never reads another value than JSON.parse from a damaged body", async () => {
    const damage = fc.array(
      fc.tuple(fc.nat(), fc.constantFrom(..."{}[]\":,\\ 1e", '"manifest":1,', ""), fc.boolean()),
      { minLength: 1, maxLength: 3 },
    );
    await fc.assert(
      fc.asyncProperty(topLevel, damage, slice, async (object, edits, sliceBytes) => {
        let text = JSON.stringify(object);
        for (const [at, piece, replace] of edits) {
          const i = at % (text.length + 1);
          text = text.slice(0, i) + piece + text.slice(i + (replace ? 1 : 0));
        }
        const bytes = Buffer.from(text);
        const whole = parsedObject(bytes.toString("utf8"));
        if (whole === undefined) return;
        const found = await scanned(bytes, sliceBytes).catch((error: unknown) => error);
        if (found instanceof Error) expect(found.message).toContain("twice");
        else expect((found as unknown[]).map(valueOf)).toEqual(expected(whole).map(valueOf));
      }),
      { numRuns: 1_000 },
    );
  });
});

const valueOf = (read: unknown): unknown => (read as { value: unknown } | undefined)?.value;

function parsedObject(text: string): Record<string, unknown> | undefined {
  try {
    const value = JSON.parse(text) as unknown;
    return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}
