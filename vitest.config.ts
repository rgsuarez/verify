import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests/unit/**/*.test.ts", "tests/integration/**/*.test.ts"],
    exclude: ["tests/e2e/**"],
    environment: "node",
    // Integration tests spawn the built CLI + Playwright Chromium; be
    // generous on the per-test ceiling. Unit tests are still snappy.
    testTimeout: 60_000,
    coverage: {
      reporter: ["text", "html"],
      include: ["src/**/*.ts"],
      exclude: ["src/cli.ts", "src/mcp/server.ts", "src/lib.ts"],
    },
  },
});
