import { verificarArranque } from "./server/arranque";

/** Node-only startup check (kept out of instrumentation.ts so the edge bundle never sees process.exit). */
export async function verificarArranqueNode(): Promise<void> {
  try {
    await verificarArranque(process.env);
  } catch (error) {
    console.error(
      `turnia web: no se puede arrancar.\n${error instanceof Error ? error.message : error}`,
    );
    process.exit(1);
  }
}
