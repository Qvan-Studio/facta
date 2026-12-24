import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { redactSecrets } from "../../src/core/redact.ts";
import { fcParams } from "../support/fc.ts";

/*
 * After a secret-named key, what stands on the same line is a value, whatever it looks like.
 * Tokens that start like an environment reference, a placeholder or a mask are left alone on
 * purpose (core/redact-assignment.ts), so they are not generated. Made-up values only.
 */

const KEYS = ["password", "DB_PASSWORD", "api_key", "client-secret", "Token", "**Password:**"] as const;
const SEPARATORS = [": ", "=", " = ", ":  "] as const;
const SAFE_CHARS = [..."abcXYZ019_.-+/=:!?#%&()|~^"];
const LOOKALIKES = ["pwd", "secret", "token:", "password=", "my-secret-phrase:", "Password=", ":", "="];

const piece = fc.oneof(fc.constantFrom(...SAFE_CHARS), fc.constantFrom(...LOOKALIKES));
const token = fc
  .tuple(fc.constantFrom("q", "Z", "7"), fc.array(piece, { minLength: 3, maxLength: 10 }))
  .map(([first, rest]) => first + rest.join(""));
const tail = fc.constantFrom("", " use it", " next-word", "\nand a new line");

const assignment = (key: string, separator: string): string =>
  key.endsWith("**") ? `${key} ` : `${key}${separator}`;

describe("redaction of a value that looks like a key", () => {
  it("never leaves a token that stands after a secret-named key on the same line", async () => {
    await fc.assert(
      fc.property(fc.constantFrom(...KEYS), fc.constantFrom(...SEPARATORS), token, tail, (key, separator, value, after) => {
        const before = assignment(key, separator);
        const { text } = redactSecrets(before + value + after);
        expect(text.startsWith(`${before}[REDACTED:assignment]`)).toBe(true);
        expect(redactSecrets(text)).toEqual({ text, redactions: [] });
      }),
      fcParams(),
    );
  });

  it.each([
    ["password: ", "MySecret" + "Password="],
    ["password: ", ["my", "secret", "phrase:"].join("-")],
    ["password: ", ["bWFkZS11cC", "pwd", "dmFsdWU="].join("")],
    ["password=", "token:"],
  ])("hides the report's shapes: %s%s", (before, value) => {
    expect(redactSecrets(`${before}${value} use it`).text).not.toContain(value);
  });
});
