import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["localdev/**/*.run.ts"],
    environment: "node",
    testTimeout: 24 * 3600 * 1000,
    hookTimeout: 600000,
  },
});
