/* The scanner on its own, with slices small enough to cut through every token. */
import { describe, expect, it } from "vitest";
import { findMembers } from "../src/json-members.ts";

const WANTED = ["manifest", "signature"] as const;

async function read(text: string, sliceBytes?: number) {
  const bytes = Buffer.from(text);
  const found = await findMembers(bytes, WANTED, sliceBytes);
  return Object.fromEntries([...found].map(([name, { start, end, depth }]) => [name, [bytes.toString("utf8", start, end), depth]]));
}

const refused = (text: string, sliceBytes?: number) =>
  expect(read(text, sliceBytes)).rejects.toMatchObject({ code: "invalid-request" });

describe("findMembers", () => {
  it.each([1, 2, 3, 7, undefined])("finds the values and their depth, in slices of %s bytes", async (slice) => {
    const text = ' {"a":[{"manifest":1}],"manifest" : {"x":[[{}],"}\\"é🜁"]} ,\n"n":-1.5e+3,"signature":"s\\\\"} ';
    expect(await read(text, slice)).toEqual({ manifest: ['{"x":[[{}],"}\\"é🜁"]}', 4], signature: ['"s\\\\"', 0] });
  });

  it("ends a number or a word where the object goes on", async () => {
    expect(await read('{"manifest":12,"signature":null}')).toEqual({ manifest: ["12", 0], signature: ["null", 0] });
  });

  it("counts an empty array or object as one level", async () => {
    expect(await read('{"manifest":{},"signature":[]}')).toEqual({ manifest: ["{}", 1], signature: ["[]", 1] });
  });

  it("finds nothing in an empty object", async () => {
    expect(await read("{}")).toEqual({});
  });

  it("takes no notice of a long name", async () => {
    expect(await read(`{"${"manifest".repeat(1_000)}":1}`)).toEqual({});
  });

  it("does not check what it does not read", async () => {
    expect(await read('{"a":[tru,,{1]],"\\x":2,"manifest":1}')).toEqual({ manifest: ["1", 0] });
  });

  it.each([
    "",
    " ",
    "[]",
    '"manifest"',
    "1",
    "{",
    '{"a"',
    '{"a":',
    '{"a":1',
    '{"a":"}',
    '{"a":[}',
    '{"a":1,}',
    "{,}",
    '{"a" 1}',
    '{"a"::1}',
    '{"a":1 2}',
    '{"a":1"b":2}',
    '{"a":%}',
    "{a:1}",
    '{"a":}',
    '{"a":1]',
    "{}{}",
    "{}x",
    "{}}",
    "\ufeff{}",
    "\u00a0{}",
    '{"\\xanifest":1}', // a bad escape in a name that has to be decoded
    '{"manifest":1,"manifest":1}',
    '{"manifest":1,"\\u006danifest":2}',
    '{"\\u0073ignature":1,"signature":2}',
  ])("refuses %j", async (text) => {
    await refused(text);
    await refused(text, 1);
  });

  it.each([1, 4, undefined])("refuses bytes that are not UTF-8, in slices of %s bytes", async (slice) => {
    for (const bad of [[0xff], [0x80], [0x80, 0x80, 0x80, 0x80, 0x80], [0xc3], [0xed, 0xa0, 0x80]]) {
      const bytes = Buffer.concat([Buffer.from('{"a":"'), Buffer.from(bad), Buffer.from('"}')]);
      await expect(findMembers(bytes, WANTED, slice)).rejects.toMatchObject({ code: "invalid-request" });
    }
  });

  it("gives the event loop a turn every few MiB", async () => {
    const bytes = Buffer.from(`{"a":"${"x".repeat(20 * 1024 * 1024)}"}`);
    let turns = 0;
    let scanning = true;
    const count = (): void => {
      if (!scanning) return;
      turns += 1;
      setImmediate(count);
    };
    setImmediate(count);
    await findMembers(bytes, WANTED);
    scanning = false;
    expect(turns).toBeGreaterThanOrEqual(4);
  });
});
