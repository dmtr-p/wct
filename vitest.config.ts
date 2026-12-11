import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    pool: "forks",
    setupFiles: ["./tests/setup.ts"],
    // Tests run on Bun's JavaScriptCore, which has no V8 coverage.
    coverage: {
      provider: "istanbul",
      include: ["src/**"],
      reporter: ["text-summary", "html", "json-summary"],
    },
  },
});
