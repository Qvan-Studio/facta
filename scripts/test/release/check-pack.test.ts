import { describe, expect, it } from "vitest";
import { checkTarball, MAX_TARBALL_BYTES, type TarballFacts } from "../../release/check-pack.ts";

const GOOD: TarballFacts = {
  manifest: {
    name: "@qvan-studio/facta",
    version: "0.2.0",
    bin: { facta: "./bin/facta.js" },
    exports: {
      ".": { "facta-source": "./src/index.ts", types: "./dist/index.d.ts", default: "./dist/index.js" },
      "./eval": { types: "./dist/eval/wire.d.ts", default: "./dist/eval/wire.js" },
    },
    dependencies: { "@qvan-studio/facta-protocol": "0.2.0" },
  },
  entries: [
    "package.json",
    "README.md",
    "LICENSE",
    "bin/facta.js",
    "dist/index.js",
    "dist/index.d.ts",
    "dist/eval/wire.js",
    "dist/eval/wire.d.ts",
    "dist/cli/main.js",
    "dist/hook-bundle.js",
    "dist/hook-bundle.LICENSE",
    "dist/viewer/index.html",
    "dist/viewer/app.css",
    "dist/viewer/main.js",
  ],
  bytes: 1000,
};

const PROTOCOL: TarballFacts = {
  manifest: { name: "@qvan-studio/facta-protocol", version: "0.2.0" },
  entries: ["package.json", "README.md", "LICENSE", "test/golden/op.json"],
  bytes: 1000,
};

const check = (facts: Partial<TarballFacts>, base = GOOD): string[] => checkTarball({ ...base, ...facts }, "0.2.0");
const withManifest = (overrides: Record<string, unknown>): string[] =>
  check({ manifest: { ...GOOD.manifest, ...overrides } });
const without = (entry: string): string[] => check({ entries: GOOD.entries.filter((e) => e !== entry) });
const withEntry = (entry: string, base = GOOD): string[] => check({ entries: [...base.entries, entry] }, base);
const only = (expected: RegExp): unknown[] => [expect.stringMatching(expected)];

describe("checkTarball", () => {
  it("accepts a good package and a good protocol package", () => {
    expect(check({})).toEqual([]);
    expect(check({}, PROTOCOL)).toEqual([]);
  });

  it.each(["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"])(
    "reports a range left unrewritten in %s",
    (field) => {
      expect(withManifest({ [field]: { a: "workspace:*" } })).toEqual(only(/workspace:\*/));
      expect(withManifest({ [field]: { a: "catalog:" } })).toEqual(only(/catalog:/));
    },
  );

  it("reports another version", () => {
    expect(withManifest({ version: "0.1.0" })).toEqual(only(/version/));
  });

  it.each(["bin/facta.js", "dist/index.js", "dist/index.d.ts", "dist/eval/wire.js", "dist/eval/wire.d.ts"])(
    "reports the missing target %s",
    (entry) => {
      expect(without(entry)).toEqual(only(new RegExp(entry)));
    },
  );

  it.each(["dependencies", "peerDependencies", "optionalDependencies"])(
    "reports a Facta package at another version in %s",
    (field) => {
      expect(withManifest({ [field]: { "@qvan-studio/facta-relay": "0.1.0" } })).toEqual(only(/facta-relay.*0\.1\.0.*0\.2\.0/));
    },
  );

  // Loaded by path at run time, so neither `bin` nor `exports` names them.
  it.each([
    "dist/cli/main.js",
    "dist/hook-bundle.js",
    "dist/hook-bundle.LICENSE",
    "dist/viewer/index.html",
    "dist/viewer/app.css",
    "dist/viewer/main.js",
  ])("reports the missing run-time file %s", (entry) => {
    expect(without(entry)).toEqual(only(new RegExp(entry)));
  });

  it("reads a bin and an export given as plain strings", () => {
    expect(withManifest({ bin: "./bin/other.js" })).toEqual(only(/bin\/other\.js/));
    expect(withManifest({ exports: "./dist/other.js" })).toEqual(only(/dist\/other\.js/));
  });

  it.each(["LICENSE", "README.md"])("reports a missing %s", (entry) => {
    expect(without(entry)).toEqual(only(new RegExp(entry)));
  });

  it.each([
    "src/index.ts",
    "test/a.test.js",
    "test/golden/op.json",
    ".tsbuild/x.d.ts",
    "dist/memory.db",
    "dist/memory.db-wal",
    ".env",
    "dist/.env.local",
    "dist/src.tsbuildinfo",
  ])("reports the entry %s", (entry) => {
    expect(withEntry(entry)).toEqual(only(/must not be published/));
  });

  it("lets the protocol package ship its golden vectors and no other test file", () => {
    expect(withEntry("test/op.test.ts", PROTOCOL)).toEqual(only(/test\/op\.test\.ts/));
  });

  it("requires the golden vectors in the protocol package", () => {
    const entries = PROTOCOL.entries.filter((e) => !e.startsWith("test/"));
    expect(check({ entries }, PROTOCOL)).toEqual(only(/test\/golden/));
  });

  it("reports a tarball that is too large", () => {
    expect(check({ bytes: MAX_TARBALL_BYTES })).toEqual(only(/bytes/));
    expect(check({ bytes: MAX_TARBALL_BYTES - 1 })).toEqual([]);
  });
});
