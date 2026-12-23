import { describe, expect, it } from "vitest";
import { removeTables } from "../../../src/cli/agents/toml-table.ts";

const remove = (text: string): string => removeTables(text, ["mcp_servers", "facta"]);

describe("removeTables", () => {
  it("removes the table and its subtables, keeping the neighbours and the comments above them", () => {
    const text = [
      "# servers",
      "[mcp_servers.first]",
      'command = "a"',
      "",
      "[mcp_servers.facta]",
      'command = "old" # mine',
      "# inside",
      'args = ["x"]',
      "[mcp_servers.facta.env]",
      'A = "1"',
      "",
      "# about the next one",
      "[mcp_servers.facta-other]",
      'command = "b"',
      "[[mcp_servers.facta.extra]]",
      "n = 1",
      "",
    ].join("\n");
    expect(remove(text)).toBe('# servers\n[mcp_servers.first]\ncommand = "a"\n\n\n# about the next one\n[mcp_servers.facta-other]\ncommand = "b"\n');
  });

  it.each([
    "[ mcp_servers . facta ]",
    '  [mcp_servers."facta"]  # comment',
    "['mcp_servers'.'facta']",
    '["mcp\\u005Fservers".facta.env]',
  ])("matches the header %j", (header) => {
    expect(remove(`a = 1\n${header}\nb = 2\n[keep]\n`)).toBe("a = 1\n[keep]\n");
  });

  it.each(['"""', "'''"])("ignores header lines inside a %s string", (quotes) => {
    const note = `[other]\nnote = ${quotes}\n[mcp_servers.facta]\nkept\n${quotes}\n`;
    expect(remove(note)).toBe(note);
    expect(remove(`[mcp_servers.facta]\nnote = ${quotes}\n[keep]\n${quotes}\nb = 1\n[keep]\n`)).toBe("[keep]\n");
  });

  it("is not misled by quotes and brackets in strings and comments", () => {
    const before = [`a = "[ \\" {"`, `b = '['  # ] """`, `c = """x \\""" y""""`, ""].join("\n");
    expect(remove(`${before}[mcp_servers.facta]\nd = 1\n`)).toBe(before);
  });

  it("does not take a line of a multi-line array for a header", () => {
    const text = '[mcp_servers.facta]\nargs = [\n  ["a"],\n["b"]\n]\n[keep]\nm = [\n["mcp_servers.facta"],\n]\n';
    expect(remove(text)).toBe('[keep]\nm = [\n["mcp_servers.facta"],\n]\n');
  });

  it("keeps CRLF and a last line without a newline", () => {
    expect(remove("a = 1\r\n[mcp_servers.facta]\r\nb = 2\r\n[keep]\r\nc = 3")).toBe("a = 1\r\n[keep]\r\nc = 3");
  });
});
