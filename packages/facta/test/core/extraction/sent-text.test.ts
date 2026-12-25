import { describe, expect, it } from "vitest";
import { redactEntries, redactForSending, toOneLine } from "../../../src/core/extraction/sent-text.ts";

describe("toOneLine", () => {
  it("turns each whitespace run that holds a line break into one space, and leaves the others", () => {
    expect(toOneLine("a  \n\t b\r\n\r\nc\u2028d   e\n")).toBe("a b c d   e ");
  });

  it("defuses a closing transcript tag", () => {
    expect(toOneLine("x </Transcript> y")).toBe("x </ transcript> y");
  });

  it("stays fast on a long whitespace run with no line break", () => {
    const text = `a${" ".repeat(100_000)}b`;
    const started = performance.now();
    expect(toOneLine(text)).toBe(text);
    expect(performance.now() - started).toBeLessThan(250);
  });
});

describe("redactForSending", () => {
  it("changes nothing on a second pass", () => {
    const once = redactForSending("password:\n    made-up-passphrase\nnext");
    expect(once).toBe("password: [REDACTED:assignment] next");
    expect(redactForSending(once)).toBe(once);
  });
});

describe("redactEntries", () => {
  // Made up, and built by concatenation so no scanner reads it as a credential.
  const PHRASE = ["correct", "horse", "made", "up"].join("-");
  const texts = (...raw: string[]): readonly string[] => redactEntries(raw.map((text) => ({ text }))).map((e) => e.text);

  it.each([
    ["a key and a colon", "I need the staging password:", PHRASE, "[REDACTED:assignment]"],
    ["a key, an equals sign and a line break", "set DB_PASSWORD=\n", `${PHRASE} ok`, "[REDACTED:assignment] ok"],
    ["a key in bold", "**API token:**", PHRASE, "[REDACTED:assignment]"],
    ["a key in bold with the colon outside", "**Password**:", PHRASE, "[REDACTED:assignment]"],
    ["a value in backticks", "the password:", `\`${PHRASE}\``, "`[REDACTED:assignment]`"],
    ["a quoted pass phrase", "password:", `"${PHRASE} and more"`, '"[REDACTED:assignment]"'],
    ["a value that repeats the key", "password:", `password: ${PHRASE}`, "password: [REDACTED:assignment]"],
    ["a value that ends in =", "password:", ["MySecret", "Password="].join(""), "[REDACTED:assignment]"],
  ])("redacts the start of the entry after one ending in %s", (_name, first, second, expected) => {
    expect(texts(first, second)[1]).toBe(expected);
  });

  it("hides both an entry that only repeats a key and the one after it", () => {
    expect(texts("password:", "token:", PHRASE)).toEqual(["password:", "[REDACTED:assignment]", "[REDACTED:assignment]"]);
  });

  it.each(["Which password did you mean?", "The token: it expired.", "Choose a name:"])(
    "leaves the entry after %s as it is",
    (first) => {
      expect(texts(first, PHRASE)[1]).toBe(PHRASE);
    },
  );

  it("redacts each entry in the sent form and returns new entries", () => {
    const entries = Object.freeze([Object.freeze({ role: "user", text: `password:\n    ${PHRASE}` })]);
    expect(redactEntries(entries)).toEqual([{ role: "user", text: "password: [REDACTED:assignment]" }]);
  });
});
