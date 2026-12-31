import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { PUBLISHED_PACKAGES } from "../../release/packages.ts";

// Text checks of release.yml: no YAML parser is a dependency. They rely on the file's layout
// (two-space indents, jobs under `jobs:`), and cannot see what GitHub does at run time.
const text = readFileSync(resolve(import.meta.dirname, "../../../.github/workflows/release.yml"), "utf8");
const code = text.split("\n").filter((line) => !/^\s*#/.test(line)).join("\n");
const [header = "", body = ""] = code.split(/^jobs:\n/m);

const jobs = new Map(
  body.split(/^(?= {2}[\w-]+:$)/m).filter((block) => block.trim() !== "").map((block) => {
    const name = /^ {2}([\w-]+):/.exec(block)?.[1] ?? "";
    return [name, block] as const;
  }),
);
const job = (name: string): string => jobs.get(name) ?? "";
const jobsMatching = (pattern: RegExp): string[] => [...jobs].filter(([, b]) => pattern.test(b)).map(([n]) => n);

/** The text of every `run:` value, inline or block. */
function runBodies(source: string): string[] {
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

describe("release.yml", () => {
  it("runs on pushed v* tags only", () => {
    expect(header).toContain('\non:\n  push:\n    tags: ["v*"]\n\n');
  });

  it("has the five jobs", () => {
    expect([...jobs.keys()]).toEqual(["verify", "publish-npm", "publish-image", "github-release", "verify-published"]);
  });

  it("grants nothing at the top and only what each job needs", () => {
    expect(header).toContain("\npermissions: {}\n");
    expect(jobsMatching(/id-token: write/)).toEqual(["publish-npm", "publish-image"]);
    expect(jobsMatching(/contents: write/)).toEqual(["github-release"]);
    expect(jobsMatching(/packages: write/)).toEqual(["publish-image"]);
    expect(jobsMatching(/attestations: write/)).toEqual(["publish-image"]);
  });

  it("publishes only from the release environment", () => {
    expect(jobsMatching(/^ {4}environment: release$/m)).toEqual(["publish-npm", "publish-image"]);
  });

  it("publishes nothing unless verify passed", () => {
    for (const name of ["publish-npm", "publish-image"]) expect(job(name)).toMatch(/^ {4}needs: verify$/m);
  });

  // Without the whole history there are no other tags to compare with, and the older-tag check passes.
  it("verifies the tag against all tags and against main", () => {
    expect(job("verify")).toMatch(/^ {10}fetch-depth: 0( #.*)?$/m);
    expect(job("verify")).toContain('bun run release:verify "$GITHUB_REF_NAME"');
    expect(job("verify")).toContain('if ! git merge-base --is-ancestor "$GITHUB_SHA" origin/main; then');
  });

  it("runs every job on a GitHub-hosted runner with a timeout", () => {
    for (const block of jobs.values()) {
      expect(block).toMatch(/^ {4}runs-on: ubuntu-latest$/m);
      expect(block).toMatch(/^ {4}timeout-minutes: \d+( #.*)?$/m);
    }
  });

  it("pins every action by commit, with its version in a comment", () => {
    const uses = text.split("\n").filter((line) => /^\s*(- )?uses:/.test(line));
    expect(uses.length).toBeGreaterThan(10);
    for (const line of uses) expect(line).toMatch(/uses: [\w./-]+@[0-9a-f]{40} # v\d+\.\d+\.\d+$/);
  });

  it("keeps expressions out of scripts", () => {
    const bodies = runBodies(code);
    expect(bodies.length).toBeGreaterThan(10);
    for (const script of bodies) expect(script).not.toContain("${{");
  });

  it("checks out the repository only to verify it and to build the image", () => {
    expect(jobsMatching(/actions\/checkout@/)).toEqual(["verify", "publish-image"]);
    expect(jobsMatching(/bun run|scripts\/|setup-bun/)).toEqual(["verify"]);
    for (const name of ["verify", "publish-image"]) expect(job(name)).toContain("persist-credentials: false");
  });

  it("uses no stored secret and no cache", () => {
    expect(code).not.toMatch(/NODE_AUTH_TOKEN|NPM_TOKEN|_authToken/);
    expect(code.match(/secrets\.\w+/g)?.every((use) => use === "secrets.GITHUB_TOKEN")).toBe(true);
    expect(code).not.toMatch(/actions\/cache|cache-from|cache-to/);
    for (const [action, setting] of [
      ["setup-bun", "no-cache: true"],
      ["setup-node", "package-manager-cache: false"],
      ["setup-qemu-action", "cache-image: false"],
      ["setup-buildx-action", "cache-binary: false"],
    ] as const) {
      const steps = code.split(/^(?= {6}- )/m).filter((step) => step.includes(`/${action}@`));
      expect(steps.length).toBeGreaterThan(0);
      for (const step of steps) expect(step).toContain(setting);
    }
  });

  it("loops over the published packages in publish order", () => {
    const names = PUBLISHED_PACKAGES.map((dir) => (dir === "facta" ? "facta" : `facta-${dir}`)).join(" ");
    const loops = [...code.matchAll(/for pkg in ([^;]+); do/g)].map((match) => match[1]);
    expect(loops.length).toBeGreaterThan(0);
    for (const loop of loops) expect(loop).toBe(names);
    expect(job("publish-npm")).toContain(`for pkg in ${names}; do`);
  });

  it("publishes the verified tarballs without running their scripts", () => {
    expect(job("publish-npm")).toContain(
      'npm publish "./tarballs/qvan-studio-$pkg-$VERSION.tgz" --ignore-scripts --access public --tag "$NPM_TAG"',
    );
    const installs = runBodies(code).join("\n").split("\n").filter((line) => /\b(npm install|npx) /.test(line));
    expect(installs.length).toBeGreaterThan(2);
    for (const line of installs) expect(line).toContain("--ignore-scripts");
  });
});
