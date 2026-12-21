/**
 * Punto de entrada: `pnpm --filter @turnia/ai eval [--json ruta] [--caso id]`.
 * Sin DEEPSEEK_API_KEY no corre nada y sale con 0 diciéndolo: jamás informa una tasa que no midió (S6).
 */
import { correrEvals } from "./runner.js";

correrEvals({ env: process.env, args: process.argv.slice(2) }).then(
  (codigo) => {
    process.exitCode = codigo;
  },
  (e: unknown) => {
    console.error(e instanceof Error ? e.message : String(e));
    process.exitCode = 1;
  },
);
