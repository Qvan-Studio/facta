import { configDefaults, defineConfig } from "vitest/config";

const PACKAGES = ["protocol", "facta", "relay", "eval"] as const;

export default defineConfig({
  resolve: { conditions: ["facta-source"] },
  ssr: { resolve: { conditions: ["facta-source"] } },
  test: {
    projects: PACKAGES.map((name) => ({
      extends: true,
      test: {
        name,
        root: `packages/${name}`,
        include: ["test/**/*.test.ts"],
        // They start real daemons: `bun run test:e2e:sync` (vitest.e2e.config.ts).
        exclude: [...configDefaults.exclude, "**/*.e2e.test.ts"],
        environment: "node",
      },
    })),
  },
});
