import { describe, expect, it } from "vitest";
import { redactForSending, toOneLine } from "../../../src/core/extraction/sent-text.ts";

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
