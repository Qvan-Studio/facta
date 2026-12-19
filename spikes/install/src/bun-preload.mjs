// Bun extracts a native addon to a temp file before loading it, and the addon then looks for its
// shared library next to that temp file (onnxruntime-node) or through a path relative to it
// (sharp -> libvips), where nothing exists: "Library not loaded: @rpath/...". Extracting the
// embedded libraries first and loading the main one by its own file name makes the OS loader reuse
// it for the addon's dependency. Imported first by the Bun entry.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { dlopen } from "bun:ffi";
import { findEmbedded } from "./bun-embedded.mjs";

const SHARED_LIB = /\.(dylib|so[.0-9]*|dll)$/;

// Embedded names keep only the last folder of the asset path (e.g. "arm64/libonnxruntime.1.dylib").
// pattern: the main library inside the embedded files; symbol: a C symbol it exports (dlopen needs one).
const LIBRARIES = [
  { name: "libvips", pattern: /@img\/sharp-(libvips-)?[a-z0-9-]+\/lib\/(lib)?vips[^/]*\.(dylib|so[.0-9]*|dll)$/, symbol: "vips_version_string" },
  { name: "onnxruntime", pattern: /(^|\/)(libonnxruntime\.1\.dylib|libonnxruntime\.so\.1|onnxruntime\.dll)$/, symbol: "OrtGetApiBase" },
];

async function preload({ pattern, symbol }) {
  const main = findEmbedded(pattern);
  if (!main) return { found: false };
  const dirName = path.posix.dirname(main.name.replaceAll("\\", "/"));
  const out = fs.mkdtempSync(path.join(os.tmpdir(), "facta-embedded-"));
  // The whole folder goes to one temp dir: Windows DLLs and the ORT providers sit next to each other.
  for (const file of Bun.embeddedFiles) {
    const name = file.name.replaceAll("\\", "/");
    if (path.posix.dirname(name) === dirName && SHARED_LIB.test(name)) {
      fs.writeFileSync(path.join(out, path.posix.basename(name)), new Uint8Array(await file.arrayBuffer()));
    }
  }
  dlopen(path.join(out, path.posix.basename(main.name.replaceAll("\\", "/"))), { [symbol]: { args: [], returns: "ptr" } });
  return { found: true, file: main.name };
}

/** One entry per library: what was preloaded, or the error. Reported in the result as meta.preload. */
export const preloaded = {};
for (const library of LIBRARIES) {
  try {
    preloaded[library.name] = await preload(library);
  } catch (error) {
    preloaded[library.name] = { found: false, error: error instanceof Error ? error.message : String(error) };
  }
}
