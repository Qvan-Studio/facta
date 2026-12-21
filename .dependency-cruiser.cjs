const path = require("node:path");

// Composition roots: the only non-test files allowed to import adapters (rule 3).
// #18 appends "^packages/facta/src/eval/wire\\.ts$" in its own PR.
const COMPOSITION_ROOTS = [
  "^packages/facta/src/daemon/wire\\.ts$",
  "^packages/facta/src/cli/wire\\.ts$",
];

// The only npm package core/** and app/** may import. Matches both a hoisted
// node_modules/zod/ and bun's isolated node_modules/.bun/zod@x/node_modules/zod/ layout.
// No other npm package and no Node built-in is allowed there.
const ALLOWED_NPM_IN_CORE_AND_APP = ["(^|/)node_modules/zod/"];

// The only files that may import a SQLite binding or sqlite-vec (and tests): the driver seam.
// `node:sqlite` and `bun:sqlite` are built-ins; the npm packages resolve under node_modules.
const SQLITE_DRIVER_FILES = "^packages/facta/src/adapters/sqlite/driver-[a-z0-9-]+\\.ts$";
const SQLITE_BINDINGS = "^(node|bun):sqlite$|(^|/)node_modules/(better-sqlite3|sqlite-vec)/";

// The only file that may import transformers.js or onnxruntime (and tests): it loads them lazily,
// so unit tests that inject a pipeline never load the native module.
const ONNX_PIPELINE_FILE = "^packages/facta/src/adapters/embedder-onnx/transformers-pipeline\\.ts$";
const ONNX_RUNTIME_PACKAGES = "(^|/)node_modules/(@huggingface/transformers|onnxruntime-node)/";

/** @type {import("dependency-cruiser").IConfiguration} */
module.exports = {
  forbidden: [
    {
      name: "core-imports-only-core", // rule 1
      severity: "error",
      comment: "The domain core is pure: it imports only core modules, zod and protocol types.",
      from: { path: "^packages/facta/src/core/" },
      to: {
        pathNot: ["^packages/facta/src/core/", "^packages/protocol/src/", ...ALLOWED_NPM_IN_CORE_AND_APP],
      },
    },
    {
      name: "core-imports-protocol-types-only", // rule 1, protocol part
      severity: "error",
      comment: "The core may use protocol types, never protocol values.",
      from: { path: "^packages/facta/src/core/" },
      to: { path: "^packages/protocol/src/", dependencyTypesNot: ["type-only"] },
    },
    {
      name: "core-reduce-no-ports", // rule 1, reduce part
      severity: "error",
      comment: "The reducer is a pure function of ops: it does not know a store or any port exists.",
      from: { path: "^packages/facta/src/core/reduce/" },
      to: { path: "^packages/facta/src/core/ports/" },
    },
    {
      name: "app-imports-only-core", // rule 2
      severity: "error",
      comment: "Application services call core and ports (and zod); never adapters, daemon or CLI.",
      from: { path: "^packages/facta/src/app/" },
      to: { pathNot: ["^packages/facta/src/(core|app)/", ...ALLOWED_NPM_IN_CORE_AND_APP] },
    },
    {
      name: "adapters-only-from-composition-roots", // rule 3
      severity: "error",
      from: {
        pathNot: ["^packages/facta/src/adapters/", "^packages/facta/test/", ...COMPOSITION_ROOTS],
      },
      to: { path: "^packages/facta/src/adapters/" },
    },
    {
      name: "sqlite-bindings-only-in-drivers", // rule 3, driver part
      severity: "error",
      comment:
        "A SQLite binding is imported only by a driver file behind the SqliteDriver seam, so changing the binding changes one file.",
      from: { pathNot: [SQLITE_DRIVER_FILES, "^packages/facta/test/"] },
      to: { path: SQLITE_BINDINGS },
    },
    {
      name: "onnx-runtime-only-in-pipeline", // rule 3, embedder part
      severity: "error",
      comment:
        "transformers.js and onnxruntime-node are imported only by embedder-onnx/transformers-pipeline.ts, which loads them lazily.",
      from: { pathNot: [ONNX_PIPELINE_FILE, "^packages/facta/test/"] },
      to: { path: ONNX_RUNTIME_PACKAGES },
    },
    {
      name: "relay-imports-only-protocol", // rule 4
      severity: "error",
      from: { path: "^packages/relay/" },
      to: { path: "^packages/", pathNot: ["^packages/(relay|protocol)/"] },
    },
    {
      name: "protocol-imports-no-workspace-package", // rule 5
      severity: "error",
      from: { path: "^packages/protocol/" },
      to: { path: "^packages/", pathNot: ["^packages/protocol/"] },
    },
    {
      name: "no-circular", // rule 6
      severity: "error",
      from: {},
      to: { circular: true },
    },
    {
      name: "not-to-unresolvable", // guard: an unresolved import would silently skip rules 1-5
      severity: "error",
      from: {},
      to: { couldNotResolve: true },
    },
  ],
  options: {
    doNotFollow: { path: "node_modules" },
    // Anchored to our own build output. Exclude also drops matching dependencies before any rule
    // runs, so a bare "dist/" would hide every npm package whose entry is under dist/.
    exclude: {
      path: ["^packages/[^/]+/dist/", "^packages/[^/]+/\\.tsbuild/", "^packages/facta/test/boundaries/fixtures/"],
    },
    tsPreCompilationDeps: true,
    // Absolute, so the config also works when run from another directory (the fixture tests).
    tsConfig: { fileName: path.join(__dirname, "tsconfig.base.json") },
    enhancedResolveOptions: {
      exportsFields: ["exports"],
      conditionNames: ["facta-source", "import", "types", "default"],
      extensions: [".ts", ".js", ".json"],
    },
  },
};
