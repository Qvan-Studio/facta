// node --test scripts/*.test.mjs
// The embed and vec_knn checks must reject degenerate model output, NaN above all: every
// comparison with NaN is false, so a naive "if (off by too much) throw" lets it through.
import assert from "node:assert/strict";
import { test } from "node:test";
import { checkVecKnn, embedOnce } from "../src/checks.mjs";

const vector = (fill) => Float32Array.from({ length: 768 }, fill);
const unit = vector((_, i) => (i === 0 ? 1 : 0));
const extractorOf = (data) => async () => ({ data });
const dbReturning = (hits) => ({ exec() {}, run() {}, all: () => hits });

test("embed accepts a unit vector", async () => {
  assert.equal((await embedOnce(extractorOf(unit))).length, 768);
});

for (const [name, data] of [
  ["all NaN", vector(() => NaN)],
  ["one NaN", vector((_, i) => (i === 5 ? NaN : unit[i]))],
  ["all zero", vector(() => 0)],
  ["infinite", vector((_, i) => (i === 0 ? Infinity : 0))],
  ["too short", unit.slice(0, 384)],
]) {
  test(`embed rejects ${name} output`, async () => {
    await assert.rejects(embedOnce(extractorOf(data)));
  });
}

test("vec_knn accepts its own row first at distance 0", () => {
  checkVecKnn(dbReturning([{ rowid: 1n, distance: 0 }, { rowid: 2n, distance: 0.9 }]), unit);
});

for (const distance of [null, NaN, 0.5]) {
  test(`vec_knn rejects distance ${distance} for its own row`, () => {
    const hits = [{ rowid: 1n, distance }, { rowid: 2n, distance: 0.9 }];
    assert.throws(() => checkVecKnn(dbReturning(hits), unit));
  });
}
