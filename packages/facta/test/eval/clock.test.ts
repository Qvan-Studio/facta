import { describe, expect, it } from "vitest";
import { createEvalClock } from "../../src/eval/clock.ts";

const START = Date.UTC(2020, 0, 1);

describe("createEvalClock", () => {
  it("starts at 2020-01-01 and advances 1 ms per call", () => {
    const clock = createEvalClock();
    expect([clock.wallMs(), clock.wallMs(), clock.now().wallMs]).toEqual([START, START + 1, START + 2]);
    expect(clock.last()).toEqual({ wallMs: START + 2, counter: 0 });
  });

  it("gives the same random bytes on every run, and different ones on every call", () => {
    const [a, b] = [createEvalClock(), createEvalClock()];
    const first = a.randomBytes(10);
    expect(b.randomBytes(10)).toEqual(first);
    expect(a.randomBytes(10)).not.toEqual(first);
  });

  it("advances past an observed remote op", () => {
    const clock = createEvalClock();
    clock.observe({ wallMs: START + 1000, counter: 3 });
    expect(clock.now()).toEqual({ wallMs: START + 1000, counter: 5 });
  });
});
