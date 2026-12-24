/**
 * Corre una vez al arrancar el servidor Node (no en `next build`, no en el runtime edge). En producción valida
 * el entorno y los roles de la base; si algo falla, el servidor no arranca y el motivo queda en el log.
 */
export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  if (process.env.NEXT_PHASE === "phase-production-build") return;
  const { verificarArranque } = await import("./server/arranque");
  try {
    await verificarArranque(process.env);
  } catch (error) {
    console.error(
      `turnia web: no se puede arrancar.\n${error instanceof Error ? error.message : error}`,
    );
    process.exit(1);
  }
}
