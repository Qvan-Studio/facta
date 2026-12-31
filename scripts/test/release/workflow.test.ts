import { describe, expect, it } from "vitest";
import { PUBLISHED_PACKAGES } from "../../release/packages.ts";
import { PINNED_ACTION, readWorkflow, RELAY_IMAGE_CALL, runBodies } from "./workflow-text.ts";

// Text checks of release.yml (see workflow-text.ts). The image check it calls is in relay-image.test.ts.
const { code, header, jobs, job, uses } = readWorkflow("release.yml");
const jobsMatching = (pattern: RegExp): string[] => [...jobs].filter(([, b]) => pattern.test(b)).map(([n]) => n);

describe("release.yml", () => {
  it("runs on pushed v* tags only", () => {
    expect(header).toContain('\non:\n  push:\n    tags: ["v*"]\n\n');
  });

  it("has the six jobs", () => {
    expect([...jobs.keys()]).toEqual(
      ["verify", "relay-image", "publish-npm", "publish-image", "github-release", "verify-published"],
    );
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

  it("publishes nothing unless verify and the image check passed", () => {
    for (const name of ["publish-npm", "publish-image"]) {
      expect(job(name)).toMatch(/^ {4}needs: \[verify, relay-image\]$/m);
    }
  });

  it("checks the image on every release, beside verify", () => {
    expect(job("relay-image").trimEnd()).toBe(RELAY_IMAGE_CALL);
  });

  // Without the whole history there are no other tags to compare with, and the older-tag check passes.
  it("verifies the tag against all tags and against main", () => {
    expect(job("verify")).toMatch(/^ {10}fetch-depth: 0( #.*)?$/m);
    expect(job("verify")).toContain('bun run release:verify "$GITHUB_REF_NAME"');
    expect(job("verify")).toContain('if ! git merge-base --is-ancestor "$GITHUB_SHA" origin/main; then');
  });

  it("runs every job on a GitHub-hosted runner with a timeout", () => {
    // A job that calls a workflow cannot set either; relay-image.test.ts checks the called jobs.
    for (const [name, block] of jobs) {
      if (name === "relay-image") continue;
      expect(block).toMatch(/^ {4}runs-on: ubuntu-latest$/m);
      expect(block).toMatch(/^ {4}timeout-minutes: \d+( #.*)?$/m);
    }
  });

  it("pins every action by commit, with its version in a comment", () => {
    // A workflow in this repository comes from the tagged commit, so it has no commit to pin.
    const local = "    uses: ./.github/workflows/relay-image.yml";
    expect(uses.filter((line) => line === local)).toHaveLength(1);
    const actions = uses.filter((line) => line !== local);
    expect(actions.length).toBeGreaterThan(10);
    for (const line of actions) expect(line).toMatch(PINNED_ACTION);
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
