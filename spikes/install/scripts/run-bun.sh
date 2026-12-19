#!/usr/bin/env bash
# Builds the Bun single-file executable (once per checkout) and runs it, writing
# <results-dir>/<label>.json whatever happened. Always exits 0 unless the arguments are wrong:
# scripts/gate.mjs decides the job status after the artifact is uploaded.
#
#   run-bun.sh <label> <results-dir> [key=value ...]    (key=value pairs become result.matrix)
#
# Env: FACTA_SPIKE_WORK (scratch dir, default mktemp), FACTA_SPIKE_MODEL_DIR (model cache),
#      FACTA_SPIKE_CUSTOM_SQLITE (macOS: path of a vanilla libsqlite3.dylib for setCustomSQLite).
# No pipelines on purpose: a pipeline would hide the exit status of the command at its head.
set -u
[ "$#" -ge 2 ] || { echo "usage: run-bun.sh <label> <results-dir> [key=value ...]" >&2; exit 2; }
LABEL=$1; RESULTS=$2; shift 2
HERE=$(cd "$(dirname "$0")" && pwd)
DIST="$HERE/../dist/bun"
EXE="$DIST/facta-spike-bun"
[ "${OS:-}" = "Windows_NT" ] && EXE="$EXE.exe"
WORK=${FACTA_SPIKE_WORK:-$(mktemp -d)}
mkdir -p "$WORK" "$RESULTS"
BUILD_LOG="$DIST/build.log"
STDOUT="$WORK/stdout.txt"; RUN_LOG="$WORK/run.log"; LOG="$WORK/install.log"
: >"$STDOUT"; : >"$RUN_LOG"

META=()
for kv in "$@"; do META+=(--meta "$kv"); done

# Build once: assemble the package, bun install, bun build --compile. Later variants reuse it.
if [ ! -f "$DIST/build.exit" ]; then
  mkdir -p "$DIST"
  BUILD_T0=$(node -p 'Date.now()')
  BUILD_CODE=0
  if node "$HERE/pack.mjs" bun >/dev/null 2>"$BUILD_LOG"; then
    (cd "$DIST" && bun install >>"$BUILD_LOG" 2>&1) && \
      (cd "$DIST" && bun "$HERE/build-bun.mjs" >>"$BUILD_LOG" 2>&1)
    BUILD_CODE=$?
  else
    BUILD_CODE=$?
  fi
  echo $(( $(node -p 'Date.now()') - BUILD_T0 )) >"$DIST/build.ms"
  echo "$BUILD_CODE" >"$DIST/build.exit"
fi
BUILD_CODE=$(cat "$DIST/build.exit")
BUILD_MS=$(cat "$DIST/build.ms")

CODE=$BUILD_CODE
if [ "$BUILD_CODE" -eq 0 ]; then
  # Hide node_modules while the binary runs, so it cannot fall back to the packages on disk
  # (Bun may bake in absolute build paths). It is restored afterwards, whatever happened.
  if mv "$DIST/node_modules" "$DIST/node_modules.hidden" 2>>"$RUN_LOG"; then
    (cd "$WORK" && "$EXE" >"$STDOUT" 2>>"$RUN_LOG")
    CODE=$?
    mv "$DIST/node_modules.hidden" "$DIST/node_modules"
  else
    # Not run: a result that could have used the packages on disk would be no evidence.
    echo "could not hide node_modules, so the binary was not run" >>"$RUN_LOG"
    CODE=1
  fi
fi
cat "$BUILD_LOG" "$RUN_LOG" >"$LOG" 2>/dev/null

ARTIFACT_BYTES=0
[ -f "$EXE" ] && ARTIFACT_BYTES=$(node -p "require('fs').statSync(process.argv[1]).size" "$EXE")

node "$HERE/finalize.mjs" --candidate bun-binary --label "$LABEL" --out "$RESULTS/$LABEL.json" \
  --stdout "$STDOUT" --log "$LOG" --exit-code "$CODE" --install-ms "$BUILD_MS" \
  --size-dir "$DIST" --artifact-bytes "$ARTIFACT_BYTES" ${META[@]+"${META[@]}"}
echo "$LABEL: spike exit code $CODE" >&2
