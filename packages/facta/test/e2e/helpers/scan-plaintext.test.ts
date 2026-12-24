import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { byteVariants, findNeedles, listFiles, needleVariants, scanDir } from "./scan-plaintext.ts";

const MARK = "factae2e0123456789abcdef";

describe("the relay data scanner", () => {
  let dir = "";
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "scan-"));
  });
  afterEach(() => rm(dir, { recursive: true, force: true }));

  const plant = (bytes: Uint8Array | string): Promise<void> => writeFile(join(dir, "planted"), bytes);
  const files = async (): Promise<string[]> => [...new Set((await scanDir(dir, needleVariants(MARK))).map(({ file }) => file))];

  describe.each(["utf8", "utf16le"] as const)("text in %s", (charset) => {
    const around = (offset: number): Buffer =>
      Buffer.concat([randomBytes(offset), Buffer.from(MARK, charset), randomBytes(5)]);

    it.each([0, 1, 2, 3])("is found raw, %i bytes into a file", async (offset) => {
      await plant(around(offset));
      expect(await files()).toEqual(["planted"]);
    });

    it("is found in lowercase hex", async () => {
      await plant(around(1).toString("hex"));
      expect(await files()).toEqual(["planted"]);
    });

    it.each(["base64", "base64url"] as const)("is found in %s at every alignment", async (encoding) => {
      for (const offset of [0, 1, 2]) {
        await plant(around(offset).toString(encoding));
        expect(await files(), `offset ${offset}`).toEqual(["planted"]);
      }
    });
  });

  it("finds key bytes that need the characters only one base64 alphabet has", async () => {
    const key = new Uint8Array(32).fill(0xff);
    for (const encoding of ["base64", "base64url"] as const) {
      await plant(Buffer.from(key).toString(encoding));
      expect(await scanDir(dir, byteVariants(key))).not.toEqual([]);
    }
  });

  it("looks into sub-directories and names the file", async () => {
    await mkdir(join(dir, "blobs", "ab"), { recursive: true });
    await writeFile(join(dir, "blobs", "ab", "op.content"), MARK);
    await writeFile(join(dir, "relay.db-wal"), "nothing");
    expect(await listFiles(dir)).toEqual([join("blobs", "ab", "op.content"), "relay.db-wal"]);
    expect(await files()).toEqual([join("blobs", "ab", "op.content")]);
  });

  it("finds nothing in random bytes", async () => {
    await plant(randomBytes(1_000_000));
    expect(await files()).toEqual([]);
  });

  it("refuses an empty needle", () => {
    expect(() => findNeedles(new Uint8Array(1), [new Uint8Array()])).toThrow("empty");
  });
});
