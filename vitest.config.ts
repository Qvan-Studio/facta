import { configDefaults, defineConfig } from "vitest/config";

const PACKAGES = ["protocol", "facta", "relay", "eval"] as const;

export default defineConfig({
  resolve: { conditions: ["facta-source"] },
  ssr: { resolve: { conditions: ["facta-source"] } },
  test: {
    projects: [
      ...PACKAGES.map((name) => ({
        extends: true as const,
        test: {
          name,
          root: `packages/${name}`,
          include: ["test/**/*.test.ts"],
          // They start real daemons: `bun run test:e2e:sync` (vitest.e2e.config.ts).
          exclude: [...configDefaults.exclude, "**/*.e2e.test.ts"],
          environment: "node",
          // Slow Windows runners need more than vitest's 5 s for tests that start daemons or copy an
          // installation. A test that checks speed sets its own, shorter limit.
          testTimeout: 20_000,
          hookTimeout: 20_000,
        },
      })),
      // The release tooling in scripts/.
      {
        extends: true,
        test: { name: "scripts", root: "scripts", include: ["test/**/*.test.ts"], environment: "node" },
      },
    ],
  },
});
