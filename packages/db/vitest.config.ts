import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    globalSetup: ["./src/test-global-setup.ts"],
    // Integration tests run whole migration chains (20+ files, sometimes twice per test to compare catalogs)
    // against a shared Postgres while the full suite runs in parallel. The default 5 s per-test timeout is
    // shorter than that work on a loaded machine; keep it well above it.
    testTimeout: 30_000,
  },
});
