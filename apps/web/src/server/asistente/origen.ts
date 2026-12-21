/** Normaliza una URL a su origen (esquema + host + puerto); `null` si no es una URL absoluta. */
function normalizar(valor: string): string | null {
  try {
    const { origin } = new URL(valor);
    return origin === "null" ? null : origin;
  } catch {
    return null;
  }
}

/**
 * Orígenes en los que se acepta un POST con cookies: la URL pública (`BETTER_AUTH_URL`) y
 * `BETTER_AUTH_TRUSTED_ORIGINS`, el mismo criterio que Better Auth. Coincidencia exacta.
 */
export function origenesPermitidos(env: Record<string, string | undefined>): string[] {
  const crudos = [
    env.BETTER_AUTH_URL?.trim() || "http://localhost:3000",
    ...(env.BETTER_AUTH_TRUSTED_ORIGINS?.split(",") ?? []).map((o) => o.trim()),
  ];
  const out: string[] = [];
  for (const c of crudos) {
    const o = c ? normalizar(c) : null;
    if (o && !out.includes(o)) out.push(o);
  }
  return out;
}

/** CSRF de un POST con cookies: el `Origin` completo tiene que estar permitido (no se mira `Host`). */
export function origenPermitido(origin: string | null, permitidos: readonly string[]): boolean {
  if (!origin) return false;
  const o = normalizar(origin);
  return o !== null && permitidos.includes(o);
}
