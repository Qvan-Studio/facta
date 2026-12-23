import { parse } from "smol-toml";

/*
 * Removing tables from TOML at the text level, so everything else keeps its comments and layout.
 * The text must already have parsed: the scan assumes valid TOML.
 */

type Quote = '"' | "'" | '"""' | "'''";

interface Scan {
  quote: Quote | null;
  depth: number; // of [ and { outside strings, which a value may leave open over lines
}

/** The index after a character inside a string, closing the string when it ends there. */
function inString(line: string, at: number, scan: Scan, quote: Quote): number {
  if (line[at] === "\\" && quote.startsWith('"')) return at + 2;
  if (!line.startsWith(quote, at)) return at + 1;
  let end = at + quote.length;
  // Up to two quotes may sit right before the closing three; the whole run ends the string.
  while (quote.length === 3 && line[end] === quote[0]) end += 1;
  scan.quote = null;
  return end;
}

function scanLine(line: string, scan: Scan): void {
  let at = 0;
  while (at < line.length) {
    const char = line[at];
    if (scan.quote !== null) {
      at = inString(line, at, scan, scan.quote);
    } else if (char === "#") {
      return;
    } else if (char === '"' || char === "'") {
      const triple = char === '"' ? '"""' : "'''";
      scan.quote = line.startsWith(triple, at) ? triple : char;
      at += scan.quote.length;
    } else {
      if (char === "[" || char === "{") scan.depth += 1;
      if (char === "]" || char === "}") scan.depth -= 1;
      at += 1;
    }
  }
}

/** The key path of a `[table]` or `[[array]]` header line, read by the parser itself. */
function headerPath(line: string): string[] {
  const path: string[] = [];
  let value: unknown = parse(line);
  for (;;) {
    const table: unknown = Array.isArray(value) ? value[0] : value;
    const [entry] = Object.entries(table as Record<string, unknown>);
    if (entry === undefined) return path;
    path.push(entry[0]);
    value = entry[1];
  }
}

/**
 * Removes every table at or below `prefix`, header to next header. Comments and blank lines just
 * before the next header stay: they are about what follows.
 */
export function removeTables(text: string, prefix: readonly string[]): string {
  const scan: Scan = { quote: null, depth: 0 };
  const kept: string[] = [];
  let trailing: string[] = [];
  let removing = false;
  for (const line of text.split(/(?<=\n)/)) {
    const atTopLevel = scan.quote === null && scan.depth === 0;
    scanLine(line, scan);
    if (atTopLevel && /^[ \t]*\[/.test(line)) {
      const path = headerPath(line);
      removing = prefix.every((key, index) => path[index] === key);
      kept.push(...trailing);
      trailing = [];
    }
    if (!removing) kept.push(line);
    else if (atTopLevel && /^\s*(#.*)?\s*$/.test(line)) trailing.push(line);
    else trailing = [];
  }
  return [...kept, ...trailing].join("");
}
