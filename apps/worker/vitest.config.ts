import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    globalSetup: ["./src/test-global-setup.ts"],
    // Integration tests wait for real BullMQ jobs against Postgres + Redis, with helpers that poll for up to
    // 10 s (esperarProcesado, esperarFallido, esperarLink). The default 5 s per-test timeout was shorter than
    // those waits and timed out on a loaded CI runner; keep the per-test timeout above the helpers' limit.
    testTimeout: 30_000,
  },
});
