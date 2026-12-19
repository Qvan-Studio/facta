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

## What it checks

Each candidate runs six checks in this order and records `ok`, `ms` and `error` for each; a
failing check never stops the later independent ones:

| Check | What it asserts |
|---|---|
| `open` | A file database in a temp dir opens; `sqlite_version()` is read |
| `fts5` | `MATCH 'pnpm'` returns the expected row first, ordered by `bm25()` |
| `vec_load` | sqlite-vec loads into the connection; `vec_version()` is read |
| `model_load` | `Xenova/bge-base-en-v1.5` (q8, pinned revision) loads through `@huggingface/transformers` |
| `embed` | One text embeds to 768 dimensions with an L2 norm within 1e-3 of 1 |
| `vec_knn` | The embedded vector plus two made-up vectors go into a `vec0` table (`distance_metric=cosine`); a `k = 2` query with the embedded vector returns its own row first |

`vec_knn` runs after `embed` because it needs the embedded vector. If `embed` failed it falls back
to a made-up vector so the extension is still exercised, and the result says so
(`meta.vectorSource: "synthetic"`).

Candidates: `node-sqlite` (`node:sqlite`, `allowExtension: true`), `better-sqlite3`, and
`bun-binary` (`bun:sqlite` in a `bun build --compile` executable). Each npm candidate has its own
tarball, so one candidate's install failure cannot break another's result.

Per run the result also carries install wall time, whether anything was compiled from source (a
line starting with `gyp info`, `gyp http`, `gyp warn` or `gyp ERR!` in the install log; npm hides
install-script output unless `foreground-scripts` is on, so the scripts turn it on), `node` and `npm`
versions, `sqlite_version()`, `vec_version()`, the `onnxruntime-node` and `sharp` versions (and
whether sharp's platform package is present), and the install size (the npx cache `_npx` directory;
for Bun, the whole build directory).

## Run it locally

```bash
cd spikes/install
export FACTA_SPIKE_MODEL_DIR="$(mktemp -d)"   # model cache, about 110 MB after the first run

# npm candidates: a real `npx --package=<tarball>` install into a fresh npm cache
bash scripts/run-npm.sh node-sqlite local-node-sqlite ./results os=local node="$(node -p process.versions.node)" npmMode=bundled
bash scripts/run-npm.sh better-sqlite3 local-better-sqlite3 ./results os=local

# Bun single binary (needs bun); on macOS also try with a vanilla SQLite
bash scripts/run-bun.sh local-bun ./results os=local variant=default
FACTA_SPIKE_CUSTOM_SQLITE="$(brew --prefix sqlite)/lib/libsqlite3.dylib" bash scripts/run-bun.sh local-bun-custom ./results os=local

node scripts/summary.mjs ./results            # Markdown table
node scripts/gate.mjs ./results/local-node-sqlite.json   # exit 1 if it did not pass
```

`dist/` and `results/` are build output (`dist/` is already in `.gitignore`; do not commit
`results/`). The run scripts never fail on a failed check: they write the result file first, so the
workflow can upload it, and `scripts/gate.mjs` then turns the result into the job status.

## How to read the results

The workflow (`.github/workflows/spike-install.yml`) runs on `workflow_dispatch` and on pull
requests that change `spikes/install/**` or the workflow. Each job uploads its result JSON as an
artifact, and the `summary` job renders every artifact into the run's step summary. A job that died
before printing a result still appears as a row with `FAIL` and the error text.

- `windows-11-arm` is informational (`continue-on-error`): its job can be red without failing the
  workflow.
- `bun-binary` on macOS runs twice. The run without `setCustomSQLite` is an expected failure
  (Apple's SQLite has no extension loading) and is reported as a notice, not as a red job.
- Inside a compiled Bun executable `sqlite-vec` cannot find its platform package, so the loadable
  library path is resolved outside the binary and passed in through `FACTA_SPIKE_VEC_PATH`; the
  result records `meta.vecPathFromEnv`. A `bun-binary` pass therefore still ships `vec0.*` as a
  separate file.

Upstream facts the checks rely on: [node:sqlite](https://nodejs.org/api/sqlite.html) (extension
loading needs `allowExtension: true`), [sqlite-vec JS](https://alexgarcia.xyz/sqlite-vec/js.html),
[bun:sqlite](https://bun.com/docs/api/sqlite) (macOS system SQLite has no extensions),
[Bun executables](https://bun.com/docs/compiler/executables).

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
