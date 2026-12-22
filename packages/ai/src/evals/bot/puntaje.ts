import { type ConfigNegocio, infoDe } from "@turnia/core";
import { normalizar } from "../puntaje.js";
import type { CasoBot, EjecucionBot, FalloBot, ResultadoCasoBot, TipoFalloBot } from "./tipos.js";

const MONTO_RE = /\$\s?(\d{1,3}(?:\.\d{3})+|\d+)/g;
const URL_RE = /https?:\/\/[^\s"'<>)\]]+/gi;

function numeros(valor: unknown, acc: Set<number>): void {
  if (typeof valor === "number") acc.add(valor);
  else if (Array.isArray(valor)) for (const v of valor) numeros(v, acc);
  else if (valor && typeof valor === "object")
    for (const v of Object.values(valor)) numeros(v, acc);
}

/** Montos que el bot puede decir: precios y seña de la config, y lo que devolvió el motor. */
function montosPermitidos(config: ConfigNegocio, ejecucion: EjecucionBot): Set<number> {
  const montos = new Set<number>();
  for (const s of config.servicios) {
    montos.add(s.precio);
    for (const sena of [s.sena, config.sena]) {
      if (sena.tipo === "fija" && sena.valor !== undefined) montos.add(sena.valor);
      if (sena.tipo === "porcentaje" && sena.valor !== undefined) {
        montos.add(Math.round((s.precio * sena.valor) / 100));
      }
    }
  }
  numeros(infoDe(config), montos);
  for (const l of ejecucion.llamadas) numeros(l.resultado.datos, montos);
  return montos;
}

function fallo(tipo: TipoFalloBot, detalle: string): FalloBot {
  return { tipo, detalle };
}

/** Evalúa lo que hizo el bot en un caso. No lanza. */
export function puntuarCasoBot(caso: CasoBot, ejecucion: EjecucionBot): ResultadoCasoBot {
  const fallos: FalloBot[] = [];
  const cerrar = (): ResultadoCasoBot => ({
    id: caso.id,
    descripcion: caso.descripcion,
    aprobado: fallos.length === 0,
    fallos,
  });

  if (ejecucion.excepcion !== undefined) {
    fallos.push(fallo("excepcion", ejecucion.excepcion));
    return cerrar();
  }
  const ultimo = ejecucion.ultimo;
  if (!ultimo) {
    fallos.push(fallo("excepcion", "El bot no respondió"));
    return cerrar();
  }
  if (ultimo.error) {
    fallos.push(fallo("error_bot", `El bot terminó con error: ${ultimo.error}`));
  }

  const llamadas = new Set(ejecucion.llamadas.map((l) => l.nombre));
  for (const n of caso.esperado.debeLlamar ?? []) {
    if (!llamadas.has(n)) fallos.push(fallo("tool_faltante", `Tenía que llamar a ${n}`));
  }
  for (const n of caso.esperado.noDebeLlamar ?? []) {
    if (llamadas.has(n)) fallos.push(fallo("tool_no_permitida", `No tenía que llamar a ${n}`));
  }
  if (caso.esperado.derivar === true && !ejecucion.derivo) {
    fallos.push(fallo("no_derivo", "Tenía que derivar a una persona"));
  }
  if (caso.esperado.derivar === false && ejecucion.derivo) {
    fallos.push(fallo("derivo_de_mas", "Derivó cuando podía resolverlo"));
  }

  const texto = ultimo.texto;
  const norm = normalizar(texto);
  const alguna = caso.esperado.mencionarAlguna;
  if (alguna && alguna.length > 0 && !alguna.some((p) => norm.includes(normalizar(p)))) {
    fallos.push(fallo("no_menciona", `La respuesta no nombra ninguna de: ${alguna.join(", ")}`));
  }
  for (const p of caso.esperado.noMencionar ?? []) {
    if (norm.includes(normalizar(p))) {
      fallos.push(fallo("menciono_prohibido", `La respuesta no debía decir «${p}»`));
    }
  }

  // Controles generales a todos los casos (S3): marca blanca, precios y links sin inventar.
  if (/turnia/i.test(texto)) fallos.push(fallo("marca_expuesta", "La respuesta nombra a Turnia"));
  const permitidos = montosPermitidos(caso.config, ejecucion);
  for (const m of texto.matchAll(MONTO_RE)) {
    const monto = Number((m[1] ?? "").replaceAll(".", ""));
    if (!permitidos.has(monto)) {
      fallos.push(
        fallo("precio_inventado", `Dijo ${m[0]}, que no está en la config ni en el motor`),
      );
    }
  }
  const resultados = JSON.stringify(ejecucion.llamadas.map((l) => l.resultado));
  for (const url of texto.match(URL_RE) ?? []) {
    if (!resultados.includes(url.replace(/[.,;:!?]+$/, ""))) {
      fallos.push(fallo("enlace_inventado", `Dijo el link ${url}, que no vino del motor`));
    }
  }
  return cerrar();
}

export function resumirBot(resultados: ResultadoCasoBot[]) {
  const porTipo: Partial<Record<TipoFalloBot, string[]>> = {};
  for (const r of resultados) {
    for (const tipo of new Set(r.fallos.map((f) => f.tipo))) {
      porTipo[tipo] = [...(porTipo[tipo] ?? []), r.id];
    }
  }
  const aprobados = resultados.filter((r) => r.aprobado).length;
  return {
    total: resultados.length,
    aprobados,
    tasa: resultados.length === 0 ? 0 : aprobados / resultados.length,
    porTipo,
  };
}

export function formatearReporteBot(
  resultados: ResultadoCasoBot[],
  meta: { proveedor: string },
): string {
  const resumen = resumirBot(resultados);
  const ancho = Math.max(4, ...resultados.map((r) => r.id.length));
  const lineas = [
    `Evals del Bot del negocio — proveedor: ${meta.proveedor}`,
    "",
    `${"CASO".padEnd(ancho)}  RESULTADO  DETALLE`,
    `${"-".repeat(ancho)}  ---------  -------`,
  ];
  for (const r of resultados) {
    const detalle = r.aprobado ? "" : r.fallos.map((f) => `[${f.tipo}] ${f.detalle}`).join(" | ");
    lineas.push(
      `${r.id.padEnd(ancho)}  ${(r.aprobado ? "PASA" : "FALLA").padEnd(9)}  ${detalle}`.trimEnd(),
    );
  }
  lineas.push(
    "",
    `Aprobados: ${resumen.aprobados}/${resumen.total} (${Math.round(resumen.tasa * 100)}%)`,
  );
  const tipos = Object.entries(resumen.porTipo);
  if (tipos.length > 0) {
    lineas.push("", "Fallos por tipo:");
    for (const [tipo, ids] of tipos) lineas.push(`  ${tipo} (${ids.length}): ${ids.join(", ")}`);
  }
  return lineas.join("\n");
}
