const path = require("node:path");

// Composition roots: the only non-test files allowed to import adapters (rule 3).
const COMPOSITION_ROOTS = [
  "^packages/facta/src/daemon/wire\\.ts$",
  "^packages/facta/src/cli/wire\\.ts$",
  "^packages/facta/src/cli/device-wire\\.ts$", // the device commands' root; only it imports cli/wire.ts
  "^packages/facta/src/eval/wire\\.ts$", // eval and bench composition root; never imported by the daemon or CLI
];

// The only npm package core/** and app/** may import. Matches both a hoisted
// node_modules/zod/ and bun's isolated node_modules/.bun/zod@x/node_modules/zod/ layout.
// No other npm package and no Node built-in is allowed there.
const ALLOWED_NPM_IN_CORE_AND_APP = ["(^|/)node_modules/zod/"];

// The only files that may import a SQLite binding or sqlite-vec (and tests): the driver seam.
// `node:sqlite` and `bun:sqlite` are built-ins; the npm packages resolve under node_modules.
const SQLITE_DRIVER_FILES = "^packages/facta/src/adapters/sqlite/driver-[a-z0-9-]+\\.ts$";
// The relay has its own seam: it may not import packages/facta.
const RELAY_SQLITE_DRIVER = "^packages/relay/src/storage/driver\\.ts$";
const SQLITE_BINDINGS = "^(node|bun):sqlite$|(^|/)node_modules/(better-sqlite3|sqlite-vec)/";

// The only file that may import transformers.js or onnxruntime (and tests): it loads them lazily,
// so unit tests that inject a pipeline never load the native module.
const ONNX_PIPELINE_FILE = "^packages/facta/src/adapters/embedder-onnx/transformers-pipeline\\.ts$";
const ONNX_RUNTIME_PACKAGES = "(^|/)node_modules/(@huggingface/transformers|onnxruntime-node)/";

// Client-safe layers (#20): `home/**` and `ipc/**` are imported by the MCP shim and the hooks, so they
// pull in no daemon, SQLite or ONNX code. `identity.ts` alone may use the Ed25519 library.
const NOBLE_CURVES = "(^|/)node_modules/@noble/curves/";
const HOME_IDENTITY = "^packages/facta/src/home/identity\\.ts$";
const HOME_EXCEPT_IDENTITY = "^packages/facta/src/home/(?!identity\\.ts$)";
const ZOD = "(^|/)node_modules/zod/";
const CRYPTO_NOBLE = "^packages/facta/src/adapters/crypto-noble/"; // #29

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
      from: { path: "^packages/facta/src/app/(?!snapshot/)" },
      to: { pathNot: ["^packages/facta/src/(core|app)/", ...ALLOWED_NPM_IN_CORE_AND_APP] },
    },
    {
      name: "app-snapshot-imports", // #35
      severity: "error",
      comment:
        "app/snapshot is rule 2 plus the protocol package: it builds and checks the snapshot wire format and its Merkle tree.",
      from: { path: "^packages/facta/src/app/snapshot/" },
      to: { pathNot: ["^packages/facta/src/(core|app)/", "^packages/protocol/src/", ...ALLOWED_NPM_IN_CORE_AND_APP] },
    },
    {
      name: "adapters-only-from-composition-roots", // rule 3
      severity: "error",
      from: {
        pathNot: [
          "^packages/facta/src/adapters/",
          "^packages/facta/test/",
          "^packages/facta/scripts/gen-crypto-vectors\\.ts$", // derives the frozen vector (#29)
          ...COMPOSITION_ROOTS,
        ],
      },
      to: { path: "^packages/facta/src/adapters/" },
    },
    {
      name: "sqlite-bindings-only-in-drivers", // rule 3, driver part
      severity: "error",
      comment:
        "A SQLite binding is imported only by a driver file behind the SqliteDriver seam, so changing the binding changes one file.",
      from: { pathNot: [SQLITE_DRIVER_FILES, RELAY_SQLITE_DRIVER, "^packages/(facta|relay)/test/"] },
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
      name: "home-ipc-client-safe", // #20
      severity: "error",
      comment:
        "home/** and ipc/** may import only home, ipc, core, Node built-ins and zod (identity.ts: see the next rule).",
      from: { path: "^packages/facta/src/(home|ipc)/", pathNot: HOME_IDENTITY },
      to: {
        pathNot: ["^packages/facta/src/(home|ipc|core)/", ZOD],
        dependencyTypesNot: ["core"],
      },
    },
    {
      name: "home-identity-imports", // #20
      severity: "error",
      comment: "home/identity.ts is the one client-safe file that may import @noble/curves.",
      from: { path: HOME_IDENTITY },
      to: {
        pathNot: ["^packages/facta/src/(home|core)/", ZOD, NOBLE_CURVES],
        dependencyTypesNot: ["core"],
      },
    },
    {
      name: "home-not-ipc", // #20
      severity: "error",
      comment: "ipc may import home; home may not import ipc.",
      from: { path: "^packages/facta/src/home/" },
      to: { path: "^packages/facta/src/ipc/" },
    },
    {
      name: "noble-only-in-identity", // #20
      severity: "error",
      comment:
        "The Ed25519 library is imported only by home/identity.ts, adapters/crypto-noble, the protocol package (which verifies signatures for the relay and the client) and tests.",
      from: { pathNot: [HOME_IDENTITY, CRYPTO_NOBLE, "^packages/(facta|relay)/test/", "^packages/protocol/"] },
      to: { path: NOBLE_CURVES },
    },
    {
      name: "crypto-noble-stays-an-adapter", // #29
      severity: "error",
      comment: "The crypto adapter gets its paths from the composition root: it never imports app, daemon, CLI or home.",
      from: { path: CRYPTO_NOBLE },
      to: { path: "^packages/facta/src/(app|daemon|cli|home)/" },
    },
    {
      name: "mcp-allowed-imports", // #20
      severity: "error",
      comment:
        "The MCP shim imports only ipc, home (not identity), core, Node built-ins, zod and the MCP SDK: it must not load SQLite or ONNX.",
      from: { path: "^packages/facta/src/mcp/" },
      to: {
        pathNot: [
          "^packages/facta/src/mcp/",
          "^packages/facta/src/ipc/",
          HOME_EXCEPT_IDENTITY,
          "^packages/facta/src/core/",
          ZOD,
          "(^|/)node_modules/@modelcontextprotocol/server/",
        ],
        dependencyTypesNot: ["core"],
      },
    },
    {
      name: "hook-allowed-imports", // #20
      severity: "error",
      comment:
        "Hooks import only ipc, home (not identity), Node built-ins and zod: they run on every prompt and must start fast.",
      from: { path: "^packages/facta/src/hook/" },
      to: {
        pathNot: ["^packages/facta/src/hook/", "^packages/facta/src/ipc/", HOME_EXCEPT_IDENTITY, ZOD],
        dependencyTypesNot: ["core"],
      },
    },
    {
      name: "hook-no-http", // #86
      severity: "error",
      comment:
        "Loading node:http costs about 14 ms of every prompt. The hook talks to the daemon over node:net (hook/http-client.ts).",
      from: { path: "^packages/facta/src/(hook/|cli/(hook-entry|adopt-home)\\.ts$)" },
      to: { path: ["^(node:)?(http|https|http2)$", "(^|/)node_modules/undici/", "^(node:)?undici$"] },
    },
    {
      name: "daemon-no-adapters-except-wire", // #20
      severity: "error",
      comment: "Only daemon/wire.ts, the composition root, builds adapters.",
      from: { path: "^packages/facta/src/daemon/", pathNot: COMPOSITION_ROOTS },
      to: { path: "^packages/facta/src/adapters/" },
    },
    {
      name: "eval-root-is-private",
      severity: "error",
      comment:
        "src/eval/ skips dedup and redaction: only the eval and bench use it, through @qvan-studio/facta/eval.",
      from: { path: "^packages/facta/src/(core|app|daemon|cli|mcp|hook|home|ipc)/" },
      to: { path: "^packages/facta/src/eval/" },
    },
    {
      name: "viewer-web-imports", // #25
      severity: "error",
      comment: "The browser code imports only itself, and types from viewer/api-types.ts.",
      from: { path: "^packages/facta/src/viewer/web/" },
      to: { pathNot: ["^packages/facta/src/viewer/web/", "^packages/facta/src/viewer/api-types\\.ts$"] },
    },
    {
      name: "viewer-web-api-types-only", // #25
      severity: "error",
      from: { path: "^packages/facta/src/viewer/web/" },
      to: { path: "^packages/facta/src/viewer/api-types\\.ts$", dependencyTypesNot: ["type-only"] },
    },
    {
      name: "viewer-server-imports", // #25
      severity: "error",
      comment: "The viewer is an inbound adapter: app, core, home, zod, Node built-ins and the HTTP server's types.",
      from: { path: "^packages/facta/src/viewer/(?!web/)" },
      to: {
        pathNot: ["^packages/facta/src/viewer/(?!web/)", "^packages/facta/src/(app|core|home|daemon)/", ZOD],
        dependencyTypesNot: ["core"],
      },
    },
    {
      name: "viewer-server-daemon-types-only", // #25
      severity: "error",
      from: { path: "^packages/facta/src/viewer/" },
      to: { path: "^packages/facta/src/daemon/", dependencyTypesNot: ["type-only"] },
    },
    {
      name: "viewer-only-from-routes-and-wire", // #25
      severity: "error",
      comment: "Only the route table and the daemon's composition root import the viewer's server modules.",
      from: {
        pathNot: [
          "^packages/facta/src/viewer/",
          "^packages/facta/test/",
          "^packages/facta/src/daemon/http/routes/index\\.ts$",
          "^packages/facta/src/daemon/wire\\.ts$",
        ],
      },
      to: { path: "^packages/facta/src/viewer/" },
    },
    {
      name: "cli-main-dynamic-commands-only", // #20
      severity: "error",
      comment: "cli/main.ts loads each command with a dynamic import(), so `facta hook` never loads SQLite.",
      from: { path: "^packages/facta/src/cli/main\\.ts$" },
      to: { path: "^packages/facta/src/cli/commands/", dependencyTypesNot: ["dynamic-import"] },
    },
    {
      name: "cli-install-steps-and-agents-imports", // #26
      severity: "error",
      comment:
        "cli/init-steps, cli/uninstall-steps, cli/install and cli/agents import only Node built-ins, zod, smol-toml, home/**, the hook settings template and other cli helpers.",
      from: { path: "^packages/facta/src/cli/(init-steps|uninstall-steps|install|agents)/" },
      to: {
        pathNot: [
          "^packages/facta/src/cli/(?!commands/|(device-)?wire\\.ts$)",
          "^packages/facta/src/home/",
          "^packages/facta/src/hook/settings-template\\.ts$",
          ZOD,
          "(^|/)node_modules/smol-toml/",
        ],
        dependencyTypesNot: ["core"],
      },
    },
    {
      name: "cli-service-imports", // #27
      severity: "error",
      comment:
        "cli/service imports only Node built-ins, home/**, the IPC client and other cli helpers: never app, daemon or adapters.",
      from: { path: "^packages/facta/src/cli/service/" },
      to: {
        pathNot: [
          "^packages/facta/src/cli/(?!commands/|(device-)?wire\\.ts$)",
          "^packages/facta/src/home/",
          "^packages/facta/src/ipc/client\\.ts$",
        ],
        dependencyTypesNot: ["core"],
      },
    },
    {
      name: "cli-wire-only-from-commands", // #26
      severity: "error",
      comment:
        "cli/wire.ts and cli/device-wire.ts build adapters: only a command loads them (and device-wire.ts loads wire.ts), and everything else gets what it needs passed in.",
      from: {
        path: "^packages/",
        pathNot: ["^packages/facta/src/cli/commands/", "^packages/facta/test/", "^packages/facta/src/cli/device-wire\\.ts$"],
      },
      to: { path: "^packages/facta/src/cli/(device-)?wire\\.ts$" },
    },
    {
      name: "cli-wire-dynamic-only", // #26
      severity: "error",
      comment: "A command loads a CLI composition root with import(), after it has checked that this platform can load adapters.",
      from: { path: "^packages/facta/src/cli/commands/" },
      to: { path: "^packages/facta/src/cli/(device-)?wire\\.ts$", dependencyTypesNot: ["dynamic-import"] },
    },
    {
      name: "relay-imports-only-protocol", // rule 4
      severity: "error",
      from: { path: "^packages/relay/" },
      to: { path: "^packages/", pathNot: ["^packages/(relay|protocol)/"] },
    },
    {
      name: "relay-only-from-cli-wire", // #30
      severity: "error",
      comment: "Outside the relay itself, only facta's cli/wire.ts imports it, and tests, which start it in-process (#32).",
      from: { path: "^packages/", pathNot: ["^packages/relay/", "^packages/facta/test/", "^packages/facta/src/cli/wire\\.ts$"] },
      to: { path: "^packages/relay/" },
    },
    {
      name: "relay-dynamic-only", // #30
      severity: "error",
      comment: "cli/wire.ts loads the relay with import(), so no other command pays for it at startup.",
      from: { path: "^packages/facta/src/cli/wire\\.ts$" },
      to: { path: "^packages/relay/", dependencyTypesNot: ["dynamic-import"] },
    },
    {
      name: "relay-routes-no-storage", // #30
      severity: "error",
      comment: "Routes parse, call a service and map errors; only services reach the storage.",
      from: { path: "^packages/relay/src/routes/" },
      to: { path: "^packages/relay/src/storage/" },
    },
    {
      name: "relay-unsigned-routes-no-auth", // #31
      severity: "error",
      comment: "Pairing and liveness are unsigned: their routes never load the auth pipeline.",
      from: { path: "^packages/relay/src/routes/(health|pairing)\\.ts$" },
      to: { path: "^packages/relay/src/http/auth\\.ts$" },
    },
    {
      name: "relay-storage-no-upper-layers", // #30
      severity: "error",
      from: { path: "^packages/relay/src/storage/" },
      to: { path: "^packages/relay/src/(services|routes|http)/" },
    },
    {
      name: "protocol-imports-no-workspace-package", // rule 5
      severity: "error",
      from: { path: "^packages/protocol/" },
      to: { path: "^packages/", pathNot: ["^packages/protocol/"] },
    },
    {
      name: "protocol-node-builtins-only-in-testing-and-scripts", // rule 5, Node part
      severity: "error",
      comment:
        "The protocol package is pure and runs in any JS runtime: Node built-ins are allowed only in src/testing/** (the golden loader) and scripts/**.",
      from: { path: "^packages/protocol/", pathNot: ["^packages/protocol/src/testing/", "^packages/protocol/scripts/"] },
      to: { dependencyTypes: ["core"] },
    },
    {
      name: "e2e-public-surfaces-only", // #38
      severity: "error",
      comment: "End-to-end tests drive the shipped programs. The one shared module is the schema of `status --json`.",
      from: { path: "^packages/facta/test/e2e/" },
      to: {
        path: "^packages/(facta/src|relay)/",
        pathNot: "^packages/facta/src/cli/status-schema\\.ts$",
        dependencyTypesNot: ["type-only"],
      },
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
      // bin/facta.js imports the build output, which does not exist before the first build.
      from: { pathNot: "^packages/facta/bin/facta\\.js$" },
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
