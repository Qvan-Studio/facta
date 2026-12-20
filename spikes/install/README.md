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

### Amendment (2026-12-20, after the first run)

This changes the rule **after** results were seen, so it is recorded here instead of edited in
above. In the [first run](https://github.com/Qvan-Studio/facta/actions/runs/50543478358) no
candidate passed the rule as written, because every candidate failed on `macos-15-intel`:
`onnxruntime-node` ships no macOS x64 binary since 1.24.1. SQLite, FTS5 and sqlite-vec all worked
there, so the cause does not depend on the SQLite binding. Two changes followed:

- **Intel Macs are not supported in v1**, and `macos-15-intel` is now informational. The other
  required runners and the preference order are unchanged.
- **The minimum Node version is 24.12.0, not 22.18.0.** Node 22 reaches end of life on 2027-04-30.
  Both Node candidates also passed on 22.18.0 in the first run.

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

# Bun single binary (needs bun 1.4.5); on macOS also try with a vanilla SQLite
bash scripts/run-bun.sh local-bun ./results os=local variant=default
FACTA_SPIKE_CUSTOM_SQLITE="$(brew --prefix sqlite)/lib/libsqlite3.dylib" bash scripts/run-bun.sh local-bun-custom ./results os=local

node scripts/summary.mjs ./results            # Markdown table
node scripts/gate.mjs ./results/local-node-sqlite.json   # exit 1 if it did not pass
node --test scripts/gyp-detect.test.mjs                  # source-build detection against sample log lines
```

`dist/` and `results/` are build output (`dist/` is already in `.gitignore`; do not commit
`results/`). The run scripts never fail on a failed check: they write the result file first, so the
workflow can upload it, and `scripts/gate.mjs` then turns the result into the job status.

## How to read the results

The workflow (`.github/workflows/spike-install.yml`) runs on `workflow_dispatch` and on pull
requests that change `spikes/install/**` or the workflow. Each job uploads its result JSON as an
artifact, and the `summary` job renders every artifact into the run's step summary. A candidate that died
before printing a result, or crashed after printing it, still appears as a row with `FAIL` and the
error text. A job that timed out or was cancelled uploads nothing, so compare the rows with the
table below: a missing row is not a pass.

- `windows-11-arm`, `macos-15-intel` and `bun-binary` on `windows-latest` are `continue-on-error`:
  their jobs can be red without failing the workflow. Their rows still say `FAIL`.
- `bun-binary` on macOS runs twice. The run without `setCustomSQLite` may fail only `vec_load` and
  `vec_knn` (Apple's SQLite has no extension loading): the workflow gates it with
  `gate.mjs --expect-fail vec_load,vec_knn`, which is red for any other failing check, a failed
  build, or a source build. An expected check that passes is reported as a notice.
- Each result records the exact `@huggingface/transformers` version that ran
  (`versions.transformers`, a column in the summary). The templates pin exact versions of
  `@huggingface/transformers`, `sqlite-vec` and `better-sqlite3`: #17 has to pin what was tested.

## What the Bun compiled binary needed

Bun 1.4.5 (the version the repository pins; `oven-sh/setup-bun` uses it too). The plain
`bun build --compile src/bin-bun.mjs` failed in these ways, on macOS arm64, in order. This list is
from local runs, not CI.

1. `vec_load`: `Cannot find package 'sqlite-vec-darwin-arm64' imported from /$bunfs/root/facta-spike-bun`.
   `sqlite-vec` cannot find its platform package inside the executable.
2. `model_load`: `Could not load the "sharp" module using the darwin-arm64 runtime`. sharp's ESM
   entry loads its addon through `createRequire`, which the bundler cannot follow (the error text
   hides the underlying module-not-found).
3. After resolving `sharp` to its CommonJS entry and embedding `node_modules/@img` with `--asset`:
   `Library not loaded: @rpath/libvips-cpp.8.18.8.dylib ... tried '/var/folders/.../T/../../sharp-libvips-darwin-arm64/lib/...' (no such file)`.
   Bun extracts the embedded addon to a temp file, and the addon looks for libvips relative to
   that temp file, not to the embedded copy.
4. `model_load`: `Cannot find module 'onnxruntime-node'`, with `Require stack:` showing the
   absolute path of `transformers.node.cjs` on the build machine. transformers.js also loads
   onnxruntime-node through `createRequire`.
5. After a build-time rewrite of that one call to `require("onnxruntime-node")` and embedding
   `onnxruntime-node/bin/napi-v6/<platform>/<arch>`:
   `Library not loaded: @rpath/libonnxruntime.1.dylib ... tried '/var/folders/.../T/libonnxruntime.1.dylib' (no such file)`.
   Same cause as 3.

What makes it pass on macOS arm64 (all in `scripts/build-bun.mjs` and `src/bun-*.mjs`):

- `compile: { aot: true, assets: [...] }` through `Bun.build` (the CLI `--asset` flag is not
  enough, because a plugin is needed), with `onnxruntime-node/bin/napi-v6/<platform>/<arch>`,
  `@img` and `sqlite-vec-<os>-<arch>` embedded. The asset list is derived from `process.platform`
  and `process.arch`, so one script covers all six runners.
- A build plugin resolves `sharp` and `@huggingface/transformers` to their published CommonJS
  entries (the real packages, no stubs) and rewrites the one `createRequire(...)("onnxruntime-node")`
  call in `transformers.node.cjs`; the build throws if that call is not found.
- At startup `src/bun-preload.mjs` writes the embedded libvips and libonnxruntime folders to temp
  directories and loads the main library with `bun:ffi` `dlopen`, by its own file name; the OS
  loader then reuses it for the addon's dependency (failures 3 and 5).
- `src/drivers/bun-sqlite.mjs` extracts the embedded `vec0.*` to a temp file and calls
  `loadExtension` on it, so sqlite-vec **is** inside the binary (no separate file to ship). A SQLite
  extension must be a real file, so it is extracted at run time.
- `scripts/run-bun.sh` moves `dist/bun/node_modules` away while the binary runs, so it cannot fall
  back to packages on disk, and moves it back afterwards. The result records `meta.vecFrom` and
  `meta.preloaded`.

Result on macOS arm64 (local): with `setCustomSQLite` every check passes; without it only `vec_load`
and `vec_knn` fail. The executable is about 219 MB. On macOS it still needs a vanilla
`libsqlite3.dylib` on disk, which is exactly what the decision rule asks about. The preload step
for Linux (`libvips-cpp.so.*`, `libonnxruntime.so.1`) and Windows (DLLs) is written from the
packages' file layouts: in CI it works on Linux x64 and arm64, and fails on Windows x64, where sharp
does not load (see [Results](#results)).

Upstream facts the checks rely on: [node:sqlite](https://nodejs.org/api/sqlite.html) (extension
loading needs `allowExtension: true`), [sqlite-vec JS](https://alexgarcia.xyz/sqlite-vec/js.html),
[bun:sqlite](https://bun.com/docs/api/sqlite) (macOS system SQLite has no extensions),
[Bun executables](https://bun.com/docs/compiler/executables).

## Results

Run: [50587258195](https://github.com/Qvan-Studio/facta/actions/runs/50587258195), 2026-12-20,
with the package versions pinned in `templates/` and a warm model cache.

**Outcome:** `node-sqlite` and `better-sqlite3` pass on every required runner, on Node 24.12.0 and
26 and with npm 12, and nothing was compiled from source. By the preference order the choice is
**`node:sqlite` in a Node package run by `npx`**, with `better-sqlite3` as the fallback.
`bun-binary` does not pass: it fails on Windows, and on macOS it needs a separately installed SQLite.

| Candidate | Runner | Node | npm | Variant | Pass | Compiled from source | Install s | Install MB | Failing checks | Notes |
|---|---|---|---|---|---|---|---|---|---|---|
| node-sqlite | ubuntu-latest | 24.12.0 | 11.6.2 |  | pass | no | 10 | 768 |  |  |
| node-sqlite | macos-latest | 24.12.0 | 11.6.2 |  | pass | no | 6 | 494 |  |  |
| node-sqlite | windows-latest | 24.12.0 | 11.6.2 |  | pass | no | 10 | 496 |  |  |
| node-sqlite | ubuntu-latest | 26.15.0 | 11.21.3 |  | pass | no | 7 | 759 |  |  |
| node-sqlite | ubuntu-24.04-arm | 26.15.0 | 11.21.3 |  | pass | no | 6 | 485 |  |  |
| node-sqlite | macos-latest | 26.15.1 | 11.21.3 |  | pass | no | 5 | 485 |  |  |
| node-sqlite | windows-latest | 26.15.1 | 11.21.3 |  | pass | no | 8 | 486 |  |  |
| node-sqlite | ubuntu-latest | 26.15.0 | 12.2.3 |  | pass | no | 4 | 486 |  |  |
| node-sqlite | macos-latest | 26.15.1 | 12.2.3 |  | pass | no | 7 | 485 |  |  |
| node-sqlite | windows-latest | 26.15.1 | 12.2.3 |  | pass | no | 7 | 486 |  |  |
| node-sqlite | macos-15-intel (informational) | 26.15.1 | 11.21.3 |  | **FAIL** | no | 11 | 487 | model_load, embed | no `onnxruntime-node` binary for macOS x64 |
| node-sqlite | windows-11-arm (informational) | 26.15.1 | 11.21.3 |  | **FAIL** | no | 6 | 483 | vec_load, vec_knn | no `sqlite-vec` package for Windows arm64 |
| better-sqlite3 | ubuntu-latest | 24.12.0 | 11.6.2 |  | pass | no | 9 | 796 |  |  |
| better-sqlite3 | macos-latest | 24.12.0 | 11.6.2 |  | pass | no | 10 | 522 |  |  |
| better-sqlite3 | windows-latest | 24.12.0 | 11.6.2 |  | pass | no | 6 | 524 |  |  |
| better-sqlite3 | ubuntu-latest | 26.15.0 | 11.21.3 |  | pass | no | 8 | 787 |  |  |
| better-sqlite3 | ubuntu-24.04-arm | 26.15.0 | 11.21.3 |  | pass | no | 6 | 514 |  |  |
| better-sqlite3 | macos-latest | 26.15.1 | 11.21.3 |  | pass | no | 7 | 513 |  |  |
| better-sqlite3 | windows-latest | 26.15.1 | 11.21.3 |  | pass | no | 6 | 515 |  |  |
| better-sqlite3 | ubuntu-latest | 26.15.0 | 12.2.3 |  | pass | no | 5 | 514 |  |  |
| better-sqlite3 | macos-latest | 26.15.1 | 12.2.3 |  | pass | no | 8 | 513 |  |  |
| better-sqlite3 | windows-latest | 26.15.1 | 12.2.3 |  | pass | no | 9 | 515 |  |  |
| better-sqlite3 | macos-15-intel (informational) | 26.15.1 | 11.21.3 |  | **FAIL** | no | 13 | 515 | model_load, embed | no `onnxruntime-node` binary for macOS x64 |
| better-sqlite3 | windows-11-arm (informational) | 26.15.1 | 11.21.3 |  | **FAIL** | no | 7 | 511 | vec_load, vec_knn | no `sqlite-vec` package for Windows arm64 |
| bun-binary | ubuntu-latest | - | - | default | pass | no | 1 | 682 |  |  |
| bun-binary | ubuntu-24.04-arm | - | - | default | pass | no | 1 | 660 |  |  |
| bun-binary | macos-latest | - | - | no setCustomSQLite | **FAIL** | no | 4 | 704 | vec_load, vec_knn | Apple's SQLite cannot load extensions |
| bun-binary | macos-latest | - | - | setCustomSQLite (Homebrew) | pass | no | 4 | 704 |  |  |
| bun-binary | windows-latest | - | - | default | **FAIL** | no | 5 | 691 | model_load, embed | sharp does not load from the executable |
| bun-binary | macos-15-intel (informational) | - | - | no setCustomSQLite | **FAIL** | no | 8 | 487 | build | no `onnxruntime-node` binary for macOS x64 |
| bun-binary | macos-15-intel (informational) | - | - | setCustomSQLite (Homebrew) | **FAIL** | no | 8 | 487 | build | no `onnxruntime-node` binary for macOS x64 |
| bun-binary | windows-11-arm (informational) | - | - | default | **FAIL** | no | 7 | 483 | build | no `sqlite-vec` package for Windows arm64 |

On `ubuntu-latest` (x64) the install is about 270 MB larger with npm 11 than with npm 12, which does
not run dependency install scripts. The likely cause, not confirmed, is `onnxruntime-node`'s install
script downloading GPU libraries that Facta does not use.
