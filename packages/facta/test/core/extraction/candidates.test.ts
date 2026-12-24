import { describe, expect, it } from "vitest";
import { finalizeCandidates, MAX_FACTS_PER_JOB } from "../../../src/core/extraction/candidates.ts";
import type { CandidateFact } from "../../../src/core/ports/index.ts";

const SCOPE = "repo:acme/widgets" as const;
const fact = (over: Partial<CandidateFact> = {}): CandidateFact =>
  Object.freeze({ text: "Use pnpm in this repo", kind: "convention", scope: "repo", tags: Object.freeze([]), ...over });

/** Made up and built by concatenation, so no secret scanner sees a literal. */
const fakeToken = (): string => "ghp" + "_" + "x".repeat(36);

describe("finalizeCandidates", () => {
  it("redacts text and tags", () => {
    const [out] = finalizeCandidates([fact({ text: `Deploy with ${fakeToken()} always`, tags: [fakeToken()] })], SCOPE);
    expect(JSON.stringify(out)).not.toContain("x".repeat(36));
    expect(out?.text).toBe("Deploy with [REDACTED:github_token] always");
  });

  it("drops a fact that is too short or only redaction markers after redaction", () => {
    const out = finalizeCandidates(
      [fact({ text: fakeToken() }), fact({ text: `${fakeToken()} ${fakeToken()}` }), fact({ text: "too short" })],
      SCOPE,
    );
    expect(out).toEqual([]);
  });

  it("drops a fact with a lone surrogate, which the memory service would refuse", () => {
    expect(finalizeCandidates([fact({ text: "Use pnpm in this repo \uD800" })], SCOPE)).toEqual([]);
  });

  it("normalizes tags and maps the scope", () => {
    const out = finalizeCandidates(
      [fact({ tags: ["Build Tools", "build-tools", "a"] }), fact({ text: "Prefers short answers", scope: "global" })],
      SCOPE,
    );
    expect(out).toEqual([
      { text: "Use pnpm in this repo", scope: SCOPE, kind: "convention", tags: ["a", "build-tools"] },
      { text: "Prefers short answers", scope: "global", kind: "convention", tags: [] },
    ]);
  });

  it("drops duplicates that differ only in case and whitespace", () => {
    const out = finalizeCandidates([fact(), fact({ text: "  use PNPM in   this repo " })], SCOPE);
    expect(out.map((f) => f.text)).toEqual(["Use pnpm in this repo"]);
  });

  it(`keeps at most ${MAX_FACTS_PER_JOB}, in order, without touching the input`, () => {
    const input = Object.freeze(Array.from({ length: 25 }, (_, i) => fact({ text: `Made-up fact number ${i}` })));
    const out = finalizeCandidates(input, SCOPE);
    expect(MAX_FACTS_PER_JOB).toBe(20);
    expect(out).toHaveLength(20);
    expect(out.at(-1)?.text).toBe("Made-up fact number 19");
    expect(input).toHaveLength(25);
  });
});
