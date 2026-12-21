import * as fc from "fast-check";

/*
 * The commands of the consistency property test: plain data, so a shrunk counterexample reads as
 * a script. `target` and friends are indexes into the versions created so far (taken modulo the
 * count), so every command is meaningful whatever happened before.
 */

export const WORDS = ["pnpm", "docker", "deploy", "tooling", "lint", "cache", "build", "retry"] as const;
export const SCOPES = ["repo:acme/widgets", "repo:acme/gadgets", "global"] as const;
/** Two embedding fingerprints; the first is the store's active index. */
export const FINGERPRINTS = [
  { fingerprint: "fake-bow|16|v1", dimensions: 16 },
  { fingerprint: "fake-bow|8|v1", dimensions: 8 },
] as const;

export type Command =
  | { readonly kind: "remember"; readonly text: string; readonly scope: (typeof SCOPES)[number] }
  | { readonly kind: "revise"; readonly target: number; readonly text: string }
  | { readonly kind: "forget"; readonly target: number }
  | { readonly kind: "pin"; readonly target: number; readonly value: boolean }
  | { readonly kind: "expire"; readonly target: number }
  | { readonly kind: "touch"; readonly target: number }
  | { readonly kind: "trim"; readonly target: number }
  | { readonly kind: "supersede"; readonly old: number; readonly next: number }
  | { readonly kind: "recordUsage"; readonly target: number }
  // One vectors.set; a target that is not searchable (forgotten, superseded, expired) is skipped.
  | { readonly kind: "set"; readonly target: number; readonly fingerprint: 0 | 1 }
  // A partial embed run: read up to `limit` pending jobs for the fingerprint and store them.
  | { readonly kind: "embed"; readonly fingerprint: 0 | 1; readonly limit: number };

const index = fc.nat({ max: 40 });
const text = fc
  .array(fc.constantFrom(...WORDS), { minLength: 1, maxLength: 3 })
  .map((words) => words.join(" "));
const fingerprint = fc.constantFrom<0 | 1>(0, 1);

export const commandArb: fc.Arbitrary<Command> = fc.oneof(
  { weight: 5, arbitrary: fc.record({ kind: fc.constant("remember" as const), text, scope: fc.constantFrom(...SCOPES) }) },
  { weight: 3, arbitrary: fc.record({ kind: fc.constant("revise" as const), target: index, text }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("forget" as const), target: index }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("pin" as const), target: index, value: fc.boolean() }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("expire" as const), target: index }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("touch" as const), target: index }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("trim" as const), target: index }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("supersede" as const), old: index, next: index }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("recordUsage" as const), target: index }) },
  { weight: 6, arbitrary: fc.record({ kind: fc.constant("set" as const), target: index, fingerprint }) },
  { weight: 4, arbitrary: fc.record({ kind: fc.constant("embed" as const), fingerprint, limit: fc.integer({ min: 1, max: 3 }) }) },
);

export const commandsArb: fc.Arbitrary<Command[]> = fc.array(commandArb, { minLength: 8, maxLength: 40, size: "large" });
