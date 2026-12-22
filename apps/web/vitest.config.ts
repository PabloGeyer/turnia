import { defineConfig } from "vitest/config";

export default defineConfig({
  // tsconfig usa `jsx: preserve` (lo compila Next); para los tests de componentes se transforma acá.
  oxc: { jsx: { runtime: "automatic" } },
  test: {
    globalSetup: ["./src/test-global-setup.ts"],
  },
});
