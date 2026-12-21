import type { Cambio } from "@turnia/core";

export interface CambiosAgrupados {
  agregados: Cambio[];
  modificados: Cambio[];
  eliminados: Cambio[];
}

/** Agrupa la lista de `diffConfig` por tipo para mostrarla, conservando el orden. */
export function agruparCambios(cambios: readonly Cambio[]): CambiosAgrupados {
  const g: CambiosAgrupados = { agregados: [], modificados: [], eliminados: [] };
  for (const c of cambios) {
    if (c.tipo === "agregado") g.agregados.push(c);
    else if (c.tipo === "eliminado") g.eliminados.push(c);
    else g.modificados.push(c);
  }
  return g;
}

const MAX_VALOR = 200;

/** Valor `antes`/`después` de un cambio como texto plano corto. */
export function formatearValor(v: unknown): string {
  let s: string;
  if (v === undefined || v === null) return "—";
  if (typeof v === "boolean") return v ? "sí" : "no";
  if (typeof v === "string" || typeof v === "number") s = String(v);
  else {
    try {
      s = JSON.stringify(v) ?? "—";
    } catch {
      s = "—";
    }
  }
  return s.length > MAX_VALOR ? `${s.slice(0, MAX_VALOR)}…` : s;
}
