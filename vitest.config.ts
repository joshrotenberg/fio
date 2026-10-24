import { defineConfig } from "vitest/config";

// The worker clones repos under data/, and those repos have tests of their own.
export default defineConfig({
  test: { exclude: ["**/node_modules/**", "**/dist/**", "data/**"], setupFiles: ["test/setup.ts"] },
});
