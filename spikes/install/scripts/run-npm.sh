#!/usr/bin/env bash
# Packs one npm candidate, installs it through a real `npx --package=<tgz>` into a cold npm cache,
# runs it, and writes <results-dir>/<label>.json whatever happened. Always exits 0 unless the
# arguments are wrong: scripts/gate.mjs decides the job status after the artifact is uploaded.
#
#   run-npm.sh <candidate> <label> <results-dir> [key=value ...]    (key=value pairs become result.matrix)
#
# Env: FACTA_SPIKE_WORK (scratch dir, default mktemp), FACTA_SPIKE_NPX (default npx),
#      FACTA_SPIKE_MODEL_DIR (model cache, read by the spike), npm_config_cache (default $WORK/npm-cache).
# No pipelines on purpose: a pipeline would hide the exit status of npx without pipefail.
set -u
[ "$#" -ge 3 ] || { echo "usage: run-npm.sh <candidate> <label> <results-dir> [key=value ...]" >&2; exit 2; }
CANDIDATE=$1; LABEL=$2; RESULTS=$3; shift 3
HERE=$(cd "$(dirname "$0")" && pwd)
WORK=${FACTA_SPIKE_WORK:-$(mktemp -d)}
mkdir -p "$WORK" "$RESULTS"
export npm_config_cache="${npm_config_cache:-$WORK/npm-cache}"
# npm hides install-script output by default; node-gyp's "gyp info" lines must be visible to detect a source build.
export npm_config_foreground_scripts=true
STDOUT="$WORK/stdout.txt"; LOG="$WORK/install.log"
: >"$STDOUT"; : >"$LOG"

META=()
for kv in "$@"; do META+=(--meta "$kv"); done

NPM_VERSION=$(${FACTA_SPIKE_NPM:-npm} --version 2>>"$LOG" | tail -n 1)
T0=$(node -p 'Date.now()')
CODE=0
if TGZ=$(node "$HERE/pack.mjs" "$CANDIDATE" 2>>"$LOG"); then
  T0=$(node -p 'Date.now()')
  ${FACTA_SPIKE_NPX:-npx} --yes --package="$TGZ" facta-spike >"$STDOUT" 2>>"$LOG"
  CODE=$?
else
  CODE=$?
  echo "pack failed with exit code $CODE" >>"$LOG"
fi
T1=$(node -p 'Date.now()')

node "$HERE/finalize.mjs" --candidate "$CANDIDATE" --label "$LABEL" --out "$RESULTS/$LABEL.json" \
  --stdout "$STDOUT" --log "$LOG" --exit-code "$CODE" --t0 "$T0" --t1 "$T1" \
  --size-dir "$npm_config_cache/_npx" --npm-version "$NPM_VERSION" ${META[@]+"${META[@]}"}
echo "$LABEL: spike exit code $CODE" >&2
