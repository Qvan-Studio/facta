import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { compareVersions } from "../../src/cli/install/compare-versions.ts";
import { FACTA_VERSION } from "../../src/ipc/version.ts";

/* What the service and upgrade parts of the install E2E rely on. None of it touches a service. */

const PACKAGE = join(dirname(fileURLToPath(import.meta.url)), "../..");
const load = async <T>(file: string): Promise<T> => (await import(pathToFileURL(join(PACKAGE, "test/e2e", file)).href)) as T;

interface Bump {
  makeNewer(from: string, to: string): string;
}
interface Preflight {
  assertFreshUserHome(home: string, userHome?: string): void;
  assertServiceAllowed(env: NodeJS.ProcessEnv): void;
}

let scratch: string;
beforeEach(async () => {
  scratch = await mkdtemp(join(tmpdir(), "f-e2e-"));
});
afterEach(async () => {
  await rm(scratch, { recursive: true, force: true });
});

const put = async (path: string, content: string): Promise<void> => {
  await mkdir(dirname(join(scratch, path)), { recursive: true });
  await writeFile(join(scratch, path), content);
};
const read = (path: string): Promise<string> => readFile(join(scratch, path), "utf8");

describe("the newer package the upgrade E2E installs", () => {
  async function built(versionModule: string, version = "0.1.0"): Promise<void> {
    await put("protocol/package.json", '{"name":"@qvan-studio/facta-protocol","version":"0.0.7"}');
    await put("relay/package.json", '{"name":"@qvan-studio/facta-relay","version":"0.0.8"}');
    const dependencies = { "@qvan-studio/facta-protocol": "workspace:*", "@qvan-studio/facta-relay": "workspace:*", zod: "4.0.0" };
    await put("facta/package.json", JSON.stringify({ name: "@qvan-studio/facta", version, dependencies, devDependencies: { x: "1" } }));
    await put("facta/bin/facta.js", "// entry");
    await put("facta/README.md", "made up");
    await put("facta/dist/ipc/version.js", versionModule);
  }

  it("has the next patch version, also where the daemon reads it, and no workspace range", async () => {
    const { makeNewer } = await load<Bump>("bump-version.mjs");
    await built('export const FACTA_VERSION = "0.1.0";\n');
    expect(makeNewer(join(scratch, "facta"), join(scratch, "newer"))).toBe("0.1.1");
    const manifest = JSON.parse(await read("newer/package.json")) as Record<string, unknown>;
    expect(manifest).toMatchObject({
      version: "0.1.1",
      dependencies: { "@qvan-studio/facta-protocol": "0.0.7", "@qvan-studio/facta-relay": "0.0.8", zod: "4.0.0" },
    });
    expect(manifest).not.toHaveProperty("devDependencies");
    expect(await read("newer/dist/ipc/version.js")).toBe('export const FACTA_VERSION = "0.1.1";\n');
    expect(await read("newer/bin/facta.js")).toBe("// entry");
  });

  // The upgrade E2E also runs on the pull request of a release candidate.
  it("is newer than a prerelease too", async () => {
    const { makeNewer } = await load<Bump>("bump-version.mjs");
    await built('export const FACTA_VERSION = "0.1.0-rc.1";\n', "0.1.0-rc.1");
    const version = makeNewer(join(scratch, "facta"), join(scratch, "newer"));
    expect(version).toBe("0.1.1");
    expect(compareVersions(version, "0.1.0-rc.1")).toBe(1);
    expect(await read("newer/dist/ipc/version.js")).toBe('export const FACTA_VERSION = "0.1.1";\n');
  });

  it("is refused when the built version is not where it is looked for", async () => {
    const { makeNewer } = await load<Bump>("bump-version.mjs");
    await built("export const OTHER = 1;\n");
    expect(() => makeNewer(join(scratch, "facta"), join(scratch, "newer"))).toThrow(/FACTA_VERSION/);
  });

  // The line bump-version rewrites is the one the source declares.
  it("finds FACTA_VERSION written the way the source writes it", async () => {
    expect(await readFile(join(PACKAGE, "src/ipc/version.ts"), "utf8")).toContain(`export const FACTA_VERSION = "${FACTA_VERSION}";`);
  });
});

describe("what guards the E2E's real service", () => {
  it("runs only on a GitHub runner", async () => {
    const { assertServiceAllowed } = await load<Preflight>("preflight.mjs");
    expect(() => assertServiceAllowed({})).toThrow(/GitHub Actions/);
    expect(() => assertServiceAllowed({ GITHUB_ACTIONS: "true" })).not.toThrow();
  });

  it("takes a user's own home only when nothing of Facta or an agent is in it", async () => {
    const { assertFreshUserHome } = await load<Preflight>("preflight.mjs");
    await put(".bashrc", "");
    await put(".facta/models/rev/model.onnx", "");
    expect(() => assertFreshUserHome(scratch, scratch)).not.toThrow();
    for (const file of [".claude.json", ".claude/settings.json", ".codex/config.toml", ".facta/token"]) {
      await put(file, "");
      expect(() => assertFreshUserHome(scratch, scratch)).toThrow(/already holds/);
      await rm(join(scratch, file.startsWith(".facta/") ? file : (file.split("/")[0] as string)), { recursive: true, force: true });
    }
    expect(() => assertFreshUserHome(scratch, homedir())).toThrow(/not the home of this user/);
  });
});

describe("what the E2E looks for when no package is installed", () => {
  interface Checks {
    assertNoServiceDefinition(home: string): void;
  }
  const checks = () => load<Checks>("service-checks.mjs");

  // Also how the run starts, and what a failed install leaves: nothing, or only the model.
  it("passes a home without a service definition", async () => {
    const { assertNoServiceDefinition } = await checks();
    expect(() => assertNoServiceDefinition(scratch)).not.toThrow();
    await put(".facta/models/rev/model.onnx", "");
    expect(() => assertNoServiceDefinition(scratch)).not.toThrow();
  });

  it.each([
    "Library/LaunchAgents/io.github.qvan-studio.facta.plist",
    ".config/systemd/user/facta.service",
    ".facta/service/facta-task.xml",
  ])("fails, naming the path, when %s is left", async (definition) => {
    const { assertNoServiceDefinition } = await checks();
    await put(definition, "made up");
    expect(() => assertNoServiceDefinition(scratch)).toThrow(join(scratch, definition));
  });
});
