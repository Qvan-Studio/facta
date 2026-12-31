import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

/** A made-up manifest that passes every release check; `overrides` breaks one thing at a time. */
export function manifest(dir: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    name: dir === "facta" ? "@qvan-studio/facta" : `@qvan-studio/facta-${dir}`,
    version: "0.2.0",
    type: "module",
    license: "AGPL-3.0-only",
    engines: { node: ">=24.12.0" },
    repository: {
      type: "git",
      url: "git+https://github.com/Qvan-Studio/facta.git",
      directory: `packages/${dir}`,
    },
    publishConfig: { access: "public" },
    ...overrides,
  };
}

export interface FixtureOptions {
  /** Changes to a package's manifest, by directory name. A new name adds a package. */
  manifests?: Record<string, Record<string, unknown>>;
  versionFile?: string;
}

export const versionSource = (version: string): string =>
  `/** Made up. */\nexport const FACTA_VERSION = "${version}";\n`;

/** A temporary workspace with the three published packages and the private `eval` package. */
export async function workspace(options: FixtureOptions = {}): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "facta-release-"));
  const manifests: Record<string, Record<string, unknown>> = {
    protocol: {},
    relay: {},
    facta: {},
    eval: { private: true, version: "0.0.0" },
  };
  for (const [dir, overrides] of Object.entries(options.manifests ?? {})) {
    manifests[dir] = { ...manifests[dir], ...overrides };
  }
  const files: Record<string, string> = {
    "packages/facta/src/ipc/version.ts": options.versionFile ?? versionSource("0.2.0"),
  };
  for (const [dir, overrides] of Object.entries(manifests)) {
    files[`packages/${dir}/package.json`] = `${JSON.stringify(manifest(dir, overrides), null, 2)}\n`;
  }
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), content);
  }
  return root;
}
