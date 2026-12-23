/**
 * Código corto y seguro de un error para el log y el `failedReason` de un job: el `codigo` propio de los errores de dominio
 * (`AlertasError`, `ConversacionError`, `ReservaError`…: `[a-z0-9_]`) o `error_interno`. Nunca el mensaje (puede traer SQL, textos o datos).
 */
export function codigoDeError(error: unknown): string {
  const c = (error as { codigo?: unknown } | null)?.codigo;
  return typeof c === "string" && /^[a-z][a-z0-9_]{0,59}$/.test(c) ? c : "error_interno";
}
