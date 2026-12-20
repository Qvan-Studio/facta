// Helpers for a Bun-compiled executable. Native libraries embedded with `--asset` live in the
// executable's virtual filesystem; the OS loader cannot open them from there, so they are written
// to a temp directory first. Only imported by the Bun entry.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** The embedded file whose path matches `pattern`, or undefined (also when not compiled). */
export function findEmbedded(pattern) {
  if (typeof Bun === "undefined" || !Bun.isStandaloneExecutable) return undefined;
  return Bun.embeddedFiles.find((file) => pattern.test(file.name.replaceAll("\\", "/")));
}

/** Writes an embedded file into a fresh temp directory under its own base name; returns the path. */
export async function extractEmbedded(file) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "facta-embedded-"));
  const target = path.join(dir, path.basename(file.name));
  fs.writeFileSync(target, new Uint8Array(await file.arrayBuffer()));
  return target;
}
