import { describe, expect, it } from "vitest";
import { PINNED_ACTION, readRepoFile, readWorkflow, RELAY_IMAGE_CALL, runBodies } from "./workflow-text.ts";

// The image check that CI and the release both run, and what it builds.
const { code, header, jobs, job, uses } = readWorkflow("relay-image.yml");

describe("relay-image.yml", () => {
  it("runs only when another workflow calls it", () => {
    expect(header).toContain("\non:\n  workflow_call:\n\n");
  });

  it("builds natively on amd64 and on arm64, each with a timeout", () => {
    expect([...jobs.keys()]).toEqual(["build"]);
    expect(job("build")).toMatch(/^ {4}runs-on: \$\{\{ matrix\.os \}\}$/m);
    expect(job("build")).toContain(
      [
        "    strategy:",
        "      fail-fast: false",
        "      matrix:",
        "        include:",
        "          - { os: ubuntu-latest, arch: x64 }",
        "          - { os: ubuntu-24.04-arm, arch: arm64 }",
        "    steps:",
      ].join("\n"),
    );
    expect(job("build")).toMatch(/^ {4}timeout-minutes: \d+$/m);
    expect(code).not.toContain("qemu");
  });

  it("starts the image and checks its health, its user and its platform", () => {
    const script = runBodies(code).join("\n");
    expect(script).toContain("docker build -f packages/relay/Dockerfile -t facta-relay:ci .");
    expect(script).toMatch(/if \[ "\$status" != healthy \]; then\n +docker logs facta-relay-ci\n +exit 1\n/);
    expect(script).toContain("curl -fsS http://127.0.0.1:8710/healthz\n");
    expect(script).toContain("uid=$(docker run --rm --entrypoint id facta-relay:ci -u)\n");
    expect(script).toContain('test "$uid" != "0"\n');
    expect(script).toContain("arch=$(docker run --rm --entrypoint node facta-relay:ci -p process.arch)\n");
    expect(script).toMatch(/if \[ "\$arch" != "\$ARCH" \]; then\n +echo .+\n +exit 1\n/);
    expect(code).toMatch(/^ {10}ARCH: \$\{\{ matrix\.arch \}\}$/m);
  });

  it("cannot skip a step or ignore its failure", () => {
    expect(code).not.toContain("continue-on-error");
    // The one condition is the clean-up's.
    expect(code.match(/^ *(- )?if:.*$/gm)).toEqual(["        if: always()"]);
  });

  it("can only read the repository, and pushes and caches nothing", () => {
    expect(header).toContain("\npermissions:\n  contents: read\n\n");
    expect(code.match(/permissions:/g)).toHaveLength(1);
    expect(code).not.toContain("secrets");
    expect(code).not.toMatch(/cache-from|cache-to|docker (login|push)|--push/);
    // Checkout is the only action: no cache or login action can come in unnoticed.
    expect(uses.map((line) => /uses: ([^@\s]+)/.exec(line)?.[1])).toEqual(["actions/checkout"]);
    expect(job("build")).toContain("persist-credentials: false");
  });

  it("pins every action by commit, with its version in a comment", () => {
    expect(uses.length).toBeGreaterThan(0);
    for (const line of uses) expect(line).toMatch(PINNED_ACTION);
  });

  it("keeps expressions out of scripts", () => {
    const bodies = runBodies(code);
    expect(bodies.length).toBeGreaterThan(2);
    for (const script of bodies) expect(script).not.toContain("${{");
  });
});

describe("ci.yml", () => {
  it("runs the same image check instead of its own copy", () => {
    const ci = readWorkflow("ci.yml");
    expect(ci.job("relay-image").trimEnd()).toBe(RELAY_IMAGE_CALL);
    expect(ci.code).not.toContain("packages/relay/Dockerfile");
  });
});

describe("the relay Dockerfile", () => {
  // Without it the arm64 image of a release is bundled by an emulated Bun.
  it("builds the bundle on the build machine's platform, and only the bundle", () => {
    const froms = readRepoFile("packages/relay/Dockerfile").split("\n").filter((line) => line.startsWith("FROM "));
    expect(froms).toHaveLength(2);
    expect(froms[0]).toMatch(/^FROM --platform=\$BUILDPLATFORM oven\/bun:[\d.]+@sha256:[0-9a-f]{64} AS build$/);
    expect(froms[1]).toMatch(/^FROM node:[\w.-]+@sha256:[0-9a-f]{64}$/);
  });
});
