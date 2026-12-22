import { mkdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { disabledHandoff, isUsableTranscript } from "../../src/daemon/extraction-handoff.ts";
import { useTempDirs } from "../support/temp-dir.ts";

describe("isUsableTranscript", () => {
  const tempDir = useTempDirs();

  async function transcript(name = "s-1.jsonl", content = "{}\n"): Promise<string> {
    const path = join(await tempDir(), name);
    await writeFile(path, content);
    return path;
  }

  it("accepts a regular .jsonl file of this user", async () => {
    expect(await isUsableTranscript(await transcript())).toBe(true);
  });

  it("rejects a missing file, another extension, a directory and a relative path", async () => {
    const dir = await tempDir();
    await mkdir(join(dir, "d.jsonl"));
    expect(await isUsableTranscript(join(dir, "gone.jsonl"))).toBe(false);
    expect(await isUsableTranscript(await transcript("s-1.json"))).toBe(false);
    expect(await isUsableTranscript(join(dir, "d.jsonl"))).toBe(false);
    expect(await isUsableTranscript("package.jsonl")).toBe(false);
  });

  // Creating a symlink needs a privilege on Windows that a user account may not have.
  it.runIf(process.platform !== "win32")("rejects a symlink, even to a usable file", async () => {
    const target = await transcript();
    const link = join(await tempDir(), "link.jsonl");
    await symlink(target, link);
    expect(await isUsableTranscript(link)).toBe(false);
  });

  it("rejects a file over the size limit", async () => {
    const path = await transcript("s-1.jsonl", "x".repeat(11));
    expect(await isUsableTranscript(path, { maxBytes: 10 })).toBe(false);
    expect(await isUsableTranscript(path, { maxBytes: 11 })).toBe(true);
  });

  it("rejects a file another user owns; without user ids (Windows) the owner is not checked", async () => {
    const path = await transcript();
    const own = process.getuid?.() ?? 0;
    expect(await isUsableTranscript(path, { uid: own + 1 })).toBe(false);
    expect(await isUsableTranscript(path, { uid: undefined })).toBe(true);
  });

  it("disabledHandoff skips every job", async () => {
    const job = {
      sessionId: "s-1",
      transcriptPath: "/home/dev/s-1.jsonl",
      repoScope: "repo:acme/widgets",
      repoRoot: "/home/dev/widgets",
      event: "session-end" as const,
      at: "2026-01-01T00:00:00.000Z",
    };
    expect(await disabledHandoff.submit(job)).toBe("skipped");
  });
});
