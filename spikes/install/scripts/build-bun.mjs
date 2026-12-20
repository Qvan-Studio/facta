// Compiles dist/bun into one executable. Run with bun, from dist/bun:  bun ../../scripts/build-bun.mjs
// Everything the native packages need at runtime is embedded with assets, per platform:
//   - onnxruntime-node: bin/napi-v6/<platform>/<arch> (its addon and libonnxruntime)
//   - sharp: the @img folder (platform addon and libvips); required by transformers.js
//   - sqlite-vec: the platform package that holds vec0.<dylib|so|dll>
// sharp and @huggingface/transformers are resolved to their CommonJS entries: the ESM entries load
// native code through createRequire, which the bundler cannot follow. These are the real packages
// (sharp/dist/index.cjs, transformers/dist/transformers.node.cjs), not stubs. transformers.js also
// calls createRequire(...)("onnxruntime-node"); that one call is rewritten to a plain require so
// the bundler follows it. Nothing else in the package is changed.
import path from "node:path";

const root = process.cwd();
const platform = process.platform;
const arch = process.arch;
const vecOs = platform === "win32" ? "windows" : platform;

const assets = [
  `node_modules/onnxruntime-node/bin/napi-v6/${platform}/${arch}`,
  "node_modules/@img",
  `node_modules/sqlite-vec-${vecOs}-${arch}`,
];

const cjsEntries = {
  sharp: path.join(root, "node_modules", "sharp", "dist", "index.cjs"),
  "@huggingface/transformers": path.join(root, "node_modules", "@huggingface", "transformers", "dist", "transformers.node.cjs"),
};
const toCjs = {
  name: "cjs-entries",
  setup(build) {
    build.onResolve({ filter: /^(sharp|@huggingface\/transformers)$/ }, (args) => ({ path: cjsEntries[args.path] }));
    build.onLoad({ filter: /transformers\.node\.cjs$/ }, async (args) => {
      const source = await Bun.file(args.path).text();
      const patched = source.replace('requireFromHere("onnxruntime-node")', 'require("onnxruntime-node")');
      if (patched === source) throw new Error("transformers.node.cjs no longer contains requireFromHere(\"onnxruntime-node\")");
      return { contents: patched, loader: "js" };
    });
  },
};

const exe = platform === "win32" ? "facta-spike-bun.exe" : "facta-spike-bun";
const result = await Bun.build({
  entrypoints: ["src/bin-bun.mjs"],
  compile: { outfile: exe, assets, aot: true },
  plugins: [toCjs],
});
for (const log of result.logs) console.error(String(log));
if (!result.success) process.exit(1);
console.log(`built ${exe} with assets: ${assets.join(", ")}`);
