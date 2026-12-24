# @qvan-studio/facta-eval

Recall-quality eval for Facta (build step 1, [#4](https://github.com/Qvan-Studio/facta/issues/4)). It
derives a fixed 10,000-memory store and labelled queries from LongMemEval, runs any backend that
implements `EvalBackend` against it, computes recall@5 and MRR, and writes a JSON report. A
backend-free BM25 reference backend ships with it, next to the real stack (SQLite store and local
embedder). The package is private and never published.

## Commands

Run from the repository root.

```bash
bun run eval:fetch                  # download + verify the dataset (first run only, about 277 MB)
bun run eval                        # fetch if missing, run the bm25 backend, write the report
bun run eval -- --per-query         # also record the top ids per query
bun run eval -- --backend bm25 --seed 20261215 --size 10000 --out out/eval-bm25.json
bun run eval -- --backend facta-sqlite-onnx --split dev   # the real stack; embeds 10,000 memories
bun run --cwd packages/eval calibrate                     # tune the ranking constants on dev
```

Flags of `eval`: `--backend <name>` (default `bm25`), `--seed <n>`, `--size <n>`, `--out <path>`
(default `packages/eval/out/eval-<backend>.json`), `--per-query`, `--split dev|test|all` (default `all`), `--summary-file <path>` (appends the Markdown
summary, for `$GITHUB_STEP_SUMMARY`), `--check-baseline <file>` and `--write-baseline <file>` (both need
`--split test` and record per-question scores as `--per-query` does; see [Baseline](#baseline)). Unknown flags fail. The script runs
with `packages/eval` as its working directory, so a relative `--out`, `--check-baseline`,
`--write-baseline` or `FACTA_EVAL_CACHE` is resolved from there, not from the repository root
(write `--check-baseline baseline.json`, not `packages/eval/baseline.json`); keep reports under an `out/` directory (any `out/` or
`.cache/` below `packages/eval` is gitignored) or use an absolute path outside the repository.

The dataset is cached in `packages/eval/.cache/longmemeval/<revision>/` (override the root with
`FACTA_EVAL_CACHE`). Both `.cache/` and `out/` are gitignored. Never commit dataset content, derived
data or reports made from the real dataset. Unit tests use a small made-up fixture and never touch the
network. The `eval` workflow runs the test split with `facta-sqlite-onnx` and compares it with the
baseline.

## Baseline

`baseline.json` holds the test-split recall@5 and MRR that CI defends (plus the dev numbers for
reference). The `eval` job fails when either drops by more than one test query (`1 / testQueries`),
or when the dataset, the backend, the embedder fingerprint, the split version or the set of test
questions differ. Raising it, or recording a new one after a deliberate change, is a reviewed commit;
nothing rewrites it. A tolerance above `1 / testQueries`, or question ids that do not match
`testQueries` and `testIdsSha256`, make the file invalid.

It also holds `testQuestions`, the recall@5 of every test question by id: ids and numbers only, as in
the calibration file, never question, answer or memory text. After the comparison, the `eval` job
summary lists the questions that scored lower ("lost") and higher ("gained") than in the baseline,
with both values, because questions that move in opposite directions can cancel out in the averages.
The list never fails the job, and expect a few entries on a runner unlike the recording one (see
below) with no code change. A baseline without `testQuestions` is compared on the averages only.

**Record it on the CI runner, never on your own machine.** The q8 model's vectors differ slightly by
CPU. On the same commit and dataset, dev split, with the pre-calibration constants:

| machine | recall@5 | MRR |
|---|---|---|
| GitHub ubuntu-latest (x64) | 0.6019 | 0.5642 |
| macOS (Apple silicon, arm64) | 0.6104 | 0.5774 |

The gap (0.0085 and 0.0132) is two to three times the tolerance, so a baseline recorded on a Mac
fails in CI.

**Record it on a slow runner.** `ubuntu-latest` is not one machine, and the scores depend on which one
runs the job. On the test split, with the calibrated constants:

| runner | runs | recall@5 | MRR | time to load the memories |
|---|---|---|---|---|
| fast (Intel Xeon 6975P-C and 8573C, AMD EPYC 9V45 and 9V74) | 8, identical | 0.6238 | 0.6085 | 13 to 27 min |
| slow (AMD EPYC 7763 and 9V74) | 2, the same to 4 decimals | 0.6196 | 0.6083 | 40 to 43 min |

The gap in recall@5 is one question, which is the whole tolerance. A baseline from a fast runner
would leave a slow one no room, so an unrelated change could fail there. With the lower one, a
change that loses two questions can pass on a fast runner.

The CPU name does not tell them apart: the EPYC 9V74 is in both rows. Go by the report's
`timingMs.bulkLoad` (over 35 minutes is slow) and rerun the job until it lands on a slow one. The
likely cause is the AVX-512 instructions, without which the q8 model is slower and rounds differently:
the slow EPYC 7763 had none, and the two fast runners that were checked had them. The job's "CPU
features" step prints what the runner has.

While `baseline.json` is missing, `--check-baseline` fails and writes the baseline of
that run to `out/eval-facta-sqlite-onnx-baseline.json`, which the job uploads in its `eval-report`
artifact: commit that file as `packages/eval/baseline.json`. To record a new one while a baseline
exists, delete the file in the same pull request, take the artifact of the failing run, and explain
why in the description. The `ci` job fails too until the file is back, because a test reads it.

## Calibration

`bun run --cwd packages/eval calibrate` chooses the core's ranking constants on the dev split only
(any other `--split` exits 2) and writes `calibration/bge-base-en-v1.5-q8-4d6cd88.json`, numbers and
ids only. It loads the 10,000 memories once. Flags: `--step pairs|min-vector|ranking|prompt|
query-instruction|all` (a single step also runs what it depends on), `--size <n>` (fewer memories,
to try the CLI) and `--out <path>`. A single step or a smaller size writes under `out/` unless
`--out` says otherwise, and a relative `--out` is resolved from `packages/eval`, so leave it out to
write the committed file.

The rules, in order: the dedup and related thresholds from `data/similarity-pairs.v1.jsonl` (labelled,
made-up pairs, split dev/test like the queries); the vector floor, the largest that costs no dev
recall@5 or MRR; the fusion weights and recency, the grid point closest to the starting values among
those within 0.002 of the best; the per-prompt floor and margin, the most correct fires with at most
5% false fires; and a comparison with and without a query instruction. `src/calibrate/` has each rule.

## Dataset

[LongMemEval](https://github.com/xiaowu0162/LongMemEval) (MIT), cleaned release
[`xiaowu0162/longmemeval-cleaned`](https://huggingface.co/datasets/xiaowu0162/longmemeval-cleaned),
file `longmemeval_s_cleaned.json` at the pinned revision `98d7416c24c778c2fee6e6f3006e7a073259d48f`
(277,383,467 bytes, SHA-256 `d6f21ea9d60a0d56f34a05b609c79c88a451d2ae03597821ea3d5a9678c3a442`).
The download is verified for size and SHA-256 and goes through a `.partial` file, so a failed or
corrupt download leaves nothing in the cache. The deprecated `xiaowu0162/longmemeval` dataset is not
used. Changing the revision or hash is a deliberate change that also resets the baseline (#19).

The dataset is MIT-licensed, but its distractor sessions come from third-party chat corpora. This
package only downloads it for local runs and never redistributes it.

Citation: Di Wu, Hongwei Wang, Wenhao Yu, Yuwei Zhang, Kai-Wei Chang, Dong Yu. "LongMemEval:
Benchmarking Chat Assistants on Long-Term Interactive Memory." ICLR 2025.
[arXiv:2410.10813](https://arxiv.org/abs/2410.10813).

## Dev/test split

`splitQueries` (`src/split.ts`) assigns every query to `dev` or `test`: inside each question type,
queries are ordered by `sha256("facta-eval-split/v1:" + queryId)`, the first `floor(n / 2)` are
`dev` and the rest `test`. Ranking constants are tuned on `dev` only. Do not look at `test` numbers
while tuning.

## Derivation rules

Implemented by `buildEvalDataset` in `src/longmemeval/derive.ts` (pure, deterministic):

1. Instances whose `question_id` ends in `_abs` (abstention) are dropped.
2. A turn's id is `<sessionId>#<turnIndex>` (0-based within the session).
3. Every `has_answer` turn of a remaining question is a memory (first occurrence wins) and joins that
   question's `relevant` list. Evidence text is never truncated.
4. The answer sessions are the union of all `answer_session_ids` (abstention questions included); none
   of their turns is ever a distractor.
5. Distractor candidates are turns of non-answer sessions, not already memories, whose trimmed length is
   20 to 2000 characters, deduplicated by turn id and then by exact trimmed text (smallest id kept).
6. Candidates are sorted by id, shuffled with a seeded Fisher-Yates (`mulberry32`, default seed
   `20261215`) and the first `size - evidence` are taken (default size 10,000). Too few candidates is an
   error.
7. Memories get scope `global` and `createdAt` from the session date (read as UTC). Queries get
   `scopes: ["global"]`, `now` from `question_date`, and sorted `relevant`.
8. Memories are sorted by `evalId`, queries by `queryId`. `derivedSha256` is the SHA-256 of
   `JSON.stringify({ memories, queries })`.

The full dataset gives 10,000 memories and 470 queries.

## Metrics

Per query, over the result ids mapped back to `evalId`s: `recallAt5` (share of relevant ids in the top 5,
the primary metric), `recallAnyAt5`, `recallAllAt5` (LongMemEval's `recall_any@k` / `recall_all@k`) and
`mrr` (reciprocal rank of the first relevant id in the top 10, else 0). Aggregates are plain means,
overall and per question type.

## Report format

`out/eval-<backend>.json` is an `EvalReport` (`schema: "facta-eval-report/v1"`, see `src/report.ts`):
`createdAt`, `gitSha`, `dataset` (name, revision, `fileSha256`, `derivedSha256`, seed, counts), `backend`,
`params`, `metrics.overall`, `metrics.byQuestionType`, `timingMs`, `perQuery` with `--per-query` or a baseline flag, and `split`
(`version`, `name`, `queries`, `idsSha256`) when `--split` is `dev` or `test`; `dataset.queries` stays
the count of the whole dataset.
Numbers are unrounded; the stdout Markdown summary rounds to 4 decimals. A change to `EvalBackend`, or to
an existing `EvalReport` field, bumps the schema string; adding an optional field does not.

## Adding a backend

Implement `EvalBackend` (`src/backend.ts`): `bulkLoad` stores every memory as given and returns
`evalId -> backend id`, `search` returns at most `k` unique backend ids, best first. The harness rejects
a short or non-unique id map and results that are too long, duplicated or unknown. Register it in
`src/backends/index.ts`, loading heavy code inside the factory. From `packages/facta` this package
imports only `@qvan-studio/facta` and `@qvan-studio/facta/eval`.

`facta-sqlite-onnx` (`src/backends/facta.ts`) uses the SQLite store and the local embedder through
the same read path as `recall`, without writing usage. One exception to "stores every memory as
given": the store rejects text over 4096 UTF-16 code units, so the backend cuts a longer one (the
full dataset has one evidence turn over it) and says so on stderr. The model is read from `$FACTA_HOME/models`
(default `~/.facta/models`) and downloaded there if missing. A search that could not embed the query
or read usage throws: a degraded search is never scored.
