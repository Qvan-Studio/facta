import { describe, expect, it } from "vitest";
import { redactEntries, redactForSending } from "../../src/core/extraction/sent-text.ts";
import { redactSecrets } from "../../src/core/redact.ts";

// Made up, and built by concatenation so no scanner reads them as credentials.
const PHRASE = ["correct", "horse", "made", "up"].join("-");
const hidden = "[REDACTED:assignment]";

const expectRedacted = (input: string, expected: string): void => {
  expect(redactSecrets(input).text).toBe(expected);
  expect(redactSecrets(expected)).toEqual({ text: expected, redactions: [] });
};

describe("redactSecrets: a key that starts with an underscore", () => {
  it.each([
    ["_token: ", ""],
    ["_password=", ""],
    ["__secret__ = ", ""],
    ["  _apiKey: ", " next"],
    ['{"_secret": "', '"}'],
    // An npm auth line. No pattern of the table covers it unless the value is an npm token.
    ["//registry.example.test/:_authToken=", ""],
    ["secrets:\n  _token: ", ""],
  ])("redacts the value in %j", (before, after) => {
    expectRedacted(before + PHRASE + after, before + hidden + after);
  });

  it.each(["the _token_ field", "def __init__(self, token):", "_count: 123456"])("leaves %j alone", (input) => {
    expect(redactSecrets(input)).toEqual({ text: input, redactions: [] });
  });
});

describe("redactSecrets: a value below its key that only looks like a key", () => {
  // No key starts with a digit, so nothing else would hide it.
  it.each(["9secret:", "1_token:", "2password="])("redacts %j", (value) => {
    expectRedacted(`password:\n${value} made-up`, `password:\n${hidden} made-up`);
  });
});

describe("redactSecrets: a value in backticks or bold after its key", () => {
  it.each([
    ["password: `", "`"],
    ["password=`", "` and more"],
    ["**Password:** `", "`"],
    ["**Password**: `", "`"],
    ["password:\n  `", "`"],
    ["**Password:** **", "**"],
    ["password: **", "** then"],
  ])("redacts the value between %j and %j", (before, after) => {
    expectRedacted(before + PHRASE + after, before + hidden + after);
  });

  it.each([
    ["a pass phrase in backticks", "password: `two made up words`", `password: \`${hidden}\``],
    ["a pass phrase in bold", "password: **two made up words**", `password: **${hidden}**`],
    ["a value ending in = in backticks", `token: \`${["made", "up="].join("")}\``, `token: \`${hidden}\``],
    ["a key inside the backticks", `password: \`token: ${PHRASE}\``, `password: \`${hidden}\``],
    ["a bold key below a bold parent", `**Secrets:**\n**Password:** ${PHRASE}`, `**Secrets:**\n**Password:** ${hidden}`],
  ])("redacts %s", (_name, input, expected) => {
    expectRedacted(input, expected);
  });

  it.each([
    "the `token` type",
    "tokens: `a` and `b`",
    "Set `password:` in the file, then run `deploy`.",
    "Use `token=` or `secret=` here.",
    "Both `password:`, `token:` are read.",
    "password: ` spaced out `",
    "Write `password:` then`deploy`.",
    "Add `token=` or`secret=`.",
    "Write `password:`then `deploy`.",
    "password: `${DB_PASSWORD}`",
    "password: `<your-password>`",
    "password: `****`",
    `password: \`${hidden}\``,
    "**Password:** **Note:** ask on call.",
    "password: **Your input**: see below",
    "password: ** not bold **",
  ])("leaves %j alone", (input) => {
    expect(redactSecrets(input)).toEqual({ text: input, redactions: [] });
  });
});

describe("redactSecrets: a second pass over bold text", () => {
  // Once the inner value is a marker, the bold around it would newly match without the guard.
  it("changes nothing", () => {
    const once = redactSecrets(`_authToken: **://_authToken${PHRASE}:key:** "**`).text;
    expect(once).not.toContain(`key:**`);
    expect(redactSecrets(once)).toEqual({ text: once, redactions: [] });
  });
});

describe("redactEntries: a newly redacted value that ends like a key", () => {
  const second = (first: string): string | undefined =>
    redactEntries([{ text: first }, { text: PHRASE }]).map((entry) => entry.text)[1];
  const TRAILING = ["made", "up", "password="].join("-");

  it.each([`password: \`${TRAILING}\``, `_token: ${TRAILING}`])("still redacts the entry after %j", (first) => {
    expect(second(first)).toBe(hidden);
  });
});

describe("redactForSending: a wider match never costs a narrower one", () => {
  // The wider value takes in text that is a key itself, whose value is only found once the lines
  // are joined. The step before the join must leave that key standing.
  it.each([
    `__secret__=-pwd=\n\n${PHRASE} next`,
    `password=**pwd = "'**${PHRASE}\n"`,
  ])("hides the value on a later line in %j", (input) => {
    expect(redactForSending(input)).not.toContain(PHRASE);
  });
});
