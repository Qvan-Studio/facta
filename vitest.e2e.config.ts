import { defineConfig } from "vitest/config";

/** `bun run test:e2e:sync`. Apart from vitest.config.ts, so that no `vitest run` starts real daemons by accident. */
export default defineConfig({
  resolve: { conditions: ["facta-source"] },
  ssr: { resolve: { conditions: ["facta-source"] } },
  test: {
    name: "e2e-sync",
    root: "packages/facta",
    include: ["test/e2e/**/*.e2e.test.ts"],
    environment: "node",
    fileParallelism: false,
    testTimeout: 480_000,
    hookTimeout: 300_000,
  },
});
