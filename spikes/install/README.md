# Install spike (build step 0)

Evidence for the two open questions in [docs/design.md](../../docs/design.md#decisions-and-open-questions):
which SQLite binding Facta uses (`node:sqlite`, `better-sqlite3` or `bun:sqlite`), and whether it
ships as a Node package run by `npx` or as a Bun-compiled single binary. Issue:
[#2](https://github.com/Qvan-Studio/facta/issues/2).

This is a spike. The code here is evidence, not product code: it is kept in the repository but is
never imported by `packages/*`, and it is not part of the bun workspace.

## Decision rule (written before any run, so the result is not cherry-picked)

1. A candidate **passes** if every check passes on every required runner with the bundled npm,
   and nothing was compiled from source.
2. Among passing candidates prefer, in order: `node-sqlite` (no native SQLite dependency to
   install at all), `better-sqlite3`, `bun-binary`.
3. A candidate that passes with bundled npm but fails with npm 12 can only be chosen if no
   candidate passes both; the design must then say so.
4. **Runtime:** a Node package run by `npx` unless both Node candidates fail. Choose
   `bun-binary` only if it passes on all required runners **without** a separately installed
   SQLite library.
5. If no candidate passes on `windows-latest`, no binding is picked: principle 5 of the design is
   reopened instead.

Required runners: `ubuntu-latest`, `ubuntu-24.04-arm`, `macos-latest` (arm64), `macos-15-intel`,
`windows-latest`. `windows-11-arm` is informational (`sqlite-vec` publishes no Windows arm64
prebuilt, so `vec_load` is expected to fail there).

## Results

Empty until the `spike-install` workflow has run. Cells are filled from the run's step summary,
never from a local run on another platform.

Run: _not run yet_

| Candidate | Runner | Node | npm | Variant | Pass | Compiled from source | Install s | Install MB | Failing checks | Notes |
|---|---|---|---|---|---|---|---|---|---|---|
| node-sqlite | ubuntu-latest | 26 | bundled (11.x) |  |  |  |  |  |  |  |
| node-sqlite | ubuntu-24.04-arm | 26 | bundled (11.x) |  |  |  |  |  |  |  |
| node-sqlite | macos-latest | 26 | bundled (11.x) |  |  |  |  |  |  |  |
| node-sqlite | macos-15-intel | 26 | bundled (11.x) |  |  |  |  |  |  |  |
| node-sqlite | windows-latest | 26 | bundled (11.x) |  |  |  |  |  |  |  |
| node-sqlite | windows-11-arm (optional) | 26 | bundled (11.x) |  |  |  |  |  |  |  |
| node-sqlite | ubuntu-latest | 22.18.0 | bundled (10.x) |  |  |  |  |  |  |  |
| node-sqlite | macos-latest | 22.18.0 | bundled (10.x) |  |  |  |  |  |  |  |
| node-sqlite | windows-latest | 22.18.0 | bundled (10.x) |  |  |  |  |  |  |  |
| node-sqlite | ubuntu-latest | 26 | 12 |  |  |  |  |  |  |  |
| node-sqlite | macos-latest | 26 | 12 |  |  |  |  |  |  |  |
| node-sqlite | windows-latest | 26 | 12 |  |  |  |  |  |  |  |
| better-sqlite3 | ubuntu-latest | 26 | bundled (11.x) |  |  |  |  |  |  |  |
| better-sqlite3 | ubuntu-24.04-arm | 26 | bundled (11.x) |  |  |  |  |  |  |  |
| better-sqlite3 | macos-latest | 26 | bundled (11.x) |  |  |  |  |  |  |  |
| better-sqlite3 | macos-15-intel | 26 | bundled (11.x) |  |  |  |  |  |  |  |
| better-sqlite3 | windows-latest | 26 | bundled (11.x) |  |  |  |  |  |  |  |
| better-sqlite3 | windows-11-arm (optional) | 26 | bundled (11.x) |  |  |  |  |  |  |  |
| better-sqlite3 | ubuntu-latest | 22.18.0 | bundled (10.x) |  |  |  |  |  |  |  |
| better-sqlite3 | macos-latest | 22.18.0 | bundled (10.x) |  |  |  |  |  |  |  |
| better-sqlite3 | windows-latest | 22.18.0 | bundled (10.x) |  |  |  |  |  |  |  |
| better-sqlite3 | ubuntu-latest | 26 | 12 |  |  |  |  |  |  |  |
| better-sqlite3 | macos-latest | 26 | 12 |  |  |  |  |  |  |  |
| better-sqlite3 | windows-latest | 26 | 12 |  |  |  |  |  |  |  |
| bun-binary | ubuntu-latest | - | - | default |  |  |  |  |  |  |
| bun-binary | ubuntu-24.04-arm | - | - | default |  |  |  |  |  |  |
| bun-binary | macos-latest | - | - | no setCustomSQLite |  |  |  |  |  |  |
| bun-binary | macos-latest | - | - | setCustomSQLite (Homebrew) |  |  |  |  |  |  |
| bun-binary | macos-15-intel | - | - | no setCustomSQLite |  |  |  |  |  |  |
| bun-binary | macos-15-intel | - | - | setCustomSQLite (Homebrew) |  |  |  |  |  |  |
| bun-binary | windows-latest | - | - | default |  |  |  |  |  |  |
| bun-binary | windows-11-arm (optional) | - | - | default |  |  |  |  |  |  |
