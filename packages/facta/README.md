# @qvan-studio/facta

The Facta client: local-first memory for coding agents. It holds the domain core, the application
services, the storage and embedding adapters, the daemon, the MCP shim and the CLI. The design is
in [docs/design.md](../../docs/design.md).

## `@qvan-studio/facta/eval` (unstable)

This subpath exists for the recall eval and the latency bench. It builds the SQLite store and the
local embedder behind the same read path as `recall`. Its bulk loader skips dedup and redaction,
so never put real memories or secrets through it. It is not a public API: anything in it may change
or disappear in any release.
