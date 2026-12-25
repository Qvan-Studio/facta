import { mkdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createTranscriptReader } from "../../../src/daemon/extraction/transcript-reader.ts";
import { useTempDirs } from "../../support/temp-dir.ts";

describe("createTranscriptReader", () => {
  const tempDir = useTempDirs();

  async function world(): Promise<{ root: string; outside: string; file: string }> {
    const root = await tempDir();
    const outside = await tempDir();
    await mkdir(join(root, "project"));
    const file = join(root, "project", "s-1.jsonl");
    await writeFile(file, '{"a":1}\n{"b":2}\n');
    await writeFile(join(outside, "secret.jsonl"), "made-up\n");
    return { root, outside, file };
  }
  const codeOf = (run: Promise<unknown>): Promise<unknown> =>
    run.then(() => "read it", (e: unknown) => (e as { code?: unknown }).code);

  it("returns the lines of a transcript under a root", async () => {
    const { root, file } = await world();
    expect(await createTranscriptReader([root])(file)).toEqual(['{"a":1}', '{"b":2}', ""]);
  });

  it("skips a root that does not exist and still honours the others", async () => {
    const { root, file } = await world();
    expect(await createTranscriptReader([join(root, "gone"), root])(file)).toHaveLength(3);
    expect(await codeOf(createTranscriptReader([join(root, "gone")])(file))).toBe("transcript_outside_root");
  });

  it("refuses a file outside every root, also through a relative climb or a sibling prefix", async () => {
    const { outside } = await world();
    const root = join(await tempDir(), "projects"); // its sibling stays inside the temp directory
    await mkdir(root);
    const read = createTranscriptReader([root]);
    expect(await codeOf(read(join(outside, "secret.jsonl")))).toBe("transcript_outside_root");
    await mkdir(`${root}-sibling`);
    await writeFile(join(`${root}-sibling`, "s.jsonl"), "x\n");
    expect(await codeOf(read(join(`${root}-sibling`, "s.jsonl")))).toBe("transcript_outside_root");
  });

  // Creating a symlink needs a privilege on Windows that a user account may not have.
  it.runIf(process.platform !== "win32")("refuses a symlink under the root that points outside it", async () => {
    const { root, outside } = await world();
    const link = join(root, "project", "link.jsonl");
    await symlink(join(outside, "secret.jsonl"), link);
    expect(await codeOf(createTranscriptReader([root])(link))).toBe("transcript_outside_root");
  });

  it("refuses another extension, a directory, a missing file and a file over the limit", async () => {
    const { root, file } = await world();
    await writeFile(join(root, "notes.txt"), "x");
    await mkdir(join(root, "dir.jsonl"));
    const read = createTranscriptReader([root]);
    expect(await codeOf(read(join(root, "notes.txt")))).toBe("transcript_outside_root");
    expect(await codeOf(read(join(root, "dir.jsonl")))).toBe("transcript_missing");
    expect(await codeOf(read(join(root, "gone.jsonl")))).toBe("transcript_missing");
    expect(await codeOf(createTranscriptReader([root], { maxBytes: 4 })(file))).toBe("transcript_too_large");
  });

  it("refuses a file another user owns", async () => {
    const { root, file } = await world();
    const uid = (process.getuid?.() ?? 0) + 1;
    expect(await codeOf(createTranscriptReader([root], { uid })(file))).toBe("transcript_missing");
  });
});
