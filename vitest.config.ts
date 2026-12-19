import { defineConfig } from "vitest/config";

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
        environment: "node",
      },
    })),
  },
});
