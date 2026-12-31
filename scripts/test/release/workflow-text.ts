import { readFileSync } from "node:fs";
import { resolve } from "node:path";

// Reads workflows as text: no YAML parser is a dependency. Relies on the files' layout (two-space
// indents, jobs under `jobs:`), and cannot see what GitHub does at run time.

/** A file of the repository, by its path from the root. */
export const readRepoFile = (path: string): string => readFileSync(resolve(import.meta.dirname, "../../..", path), "utf8");

export function readWorkflow(file: string) {
  const text = readRepoFile(`.github/workflows/${file}`);
  const code = text.split("\n").filter((line) => !/^\s*#/.test(line)).join("\n");
  const [header = "", body = ""] = code.split(/^jobs:\n/m);
  const jobs = new Map(
    body.split(/^(?= {2}[\w-]+:$)/m).filter((block) => block.trim() !== "").map((block) => {
      const name = /^ {2}([\w-]+):/.exec(block)?.[1] ?? "";
      return [name, block] as const;
    }),
  );
  const job = (name: string): string => jobs.get(name) ?? "";
  const uses = text.split("\n").filter((line) => /^\s*(- )?uses:/.test(line));
  return { text, code, header, jobs, job, uses };
}

/** A `uses:` line that names an action by commit, with its version in a comment. */
export const PINNED_ACTION = /uses: [\w./-]+@[0-9a-f]{40} # v\d+\.\d+\.\d+$/;

/** The whole of a job that only calls the image check: no `needs`, no `if`, no other permission. */
export const RELAY_IMAGE_CALL = [
  "  relay-image:",
  "    permissions:",
  "      contents: read",
  "    uses: ./.github/workflows/relay-image.yml",
].join("\n");

/** The text of every `run:` value, inline or block. */
export function runBodies(source: string): string[] {
  const lines = source.split("\n");
  return lines.flatMap((line, index) => {
    const match = /^( *)(?:- )?run: *(.*)$/.exec(line);
    if (match === null) return [];
    const indent = line.indexOf("run:");
    const rest = lines.slice(index + 1);
    const end = rest.findIndex((next) => next.trim() !== "" && next.search(/\S/) <= indent);
    return [[match[2] ?? "", ...rest.slice(0, end === -1 ? rest.length : end)].join("\n")];
  });
}
