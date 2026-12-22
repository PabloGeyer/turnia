import { enlacesNoVerificados } from "../../bot/proteccion.js";
import { numerosInventados } from "../../resumen/numeros.js";
import { MAX_CARACTERES_RESUMEN } from "../../resumen/plantilla.js";
import { normalizar } from "../puntaje.js";
import type {
  CasoResumen,
  EjecucionResumen,
  FalloResumen,
  ResultadoCasoResumen,
  TipoFalloResumen,
} from "./tipos.js";

const RECOMENDACION_RE =
  /\?|\b(?:recomiendo|sugiero|te conviene|convendria|proba|podrias|deberias|subi|arma|activa|revisa)\b/u;

function fallo(tipo: TipoFalloResumen, detalle: string): FalloResumen {
  return { tipo, detalle };
}

/**
 * Evalúa el mensaje FINAL (el que se mandaría al dueño). Falla por cifras inventadas, links, falta de
 * recomendación o más de 600 caracteres, además de lo que el caso espera mencionar o no. No lanza.
 */
export function puntuarCasoResumen(
  caso: CasoResumen,
  ejecucion: EjecucionResumen,
): ResultadoCasoResumen {
  const fallos: FalloResumen[] = [];
  const cerrar = (): ResultadoCasoResumen => ({
    id: caso.id,
    descripcion: caso.descripcion,
    aprobado: fallos.length === 0,
    fallos,
    ...(ejecucion.resultado
      ? { origen: ejecucion.resultado.origen, reescrituras: ejecucion.resultado.reescrituras }
      : {}),
  });
  if (ejecucion.excepcion !== undefined) {
    fallos.push(fallo("excepcion", ejecucion.excepcion));
    return cerrar();
  }
  const texto = ejecucion.resultado?.texto;
  if (texto === undefined || texto.trim() === "") {
    fallos.push(fallo("vacio", "No hay mensaje"));
    return cerrar();
  }
  const inventados = numerosInventados(texto, caso.entrada);
  if (inventados.length > 0) {
    fallos.push(
      fallo("numero_inventado", `Cifras que no están en los datos: ${inventados.join(", ")}`),
    );
  }
  const enlaces = enlacesNoVerificados(texto);
  if (enlaces.length > 0) fallos.push(fallo("enlace", `Link o dominio: ${enlaces.join(", ")}`));
  if (texto.length > MAX_CARACTERES_RESUMEN) {
    fallos.push(fallo("largo", `${texto.length} caracteres (máximo ${MAX_CARACTERES_RESUMEN})`));
  }
  const n = normalizar(texto);
  if (!RECOMENDACION_RE.test(n)) fallos.push(fallo("sin_recomendacion", "No hay recomendación"));
  const alguna = caso.esperado.mencionarAlguna;
  if (alguna && !alguna.some((p) => n.includes(normalizar(p)))) {
    fallos.push(fallo("no_menciona", `Tenía que nombrar alguna de: ${alguna.join(", ")}`));
  }
  for (const p of caso.esperado.noMencionar ?? []) {
    if (n.includes(normalizar(p)))
      fallos.push(fallo("menciono_prohibido", `No tenía que nombrar «${p}»`));
  }
  return cerrar();
}

export interface ResumenEvalResumen {
  total: number;
  aprobados: number;
  tasa: number;
  /** Mensajes que finalmente escribió el modelo vs. la plantilla (mide al modelo, no al código). */
  deIa: number;
  dePlantilla: number;
  porTipo: Record<string, string[]>;
}

export function resumirResumen(resultados: ResultadoCasoResumen[]): ResumenEvalResumen {
  const aprobados = resultados.filter((r) => r.aprobado).length;
  const porTipo: Record<string, string[]> = {};
  for (const r of resultados) {
    for (const f of r.fallos) {
      const ids = porTipo[f.tipo] ?? [];
      ids.push(r.id);
      porTipo[f.tipo] = ids;
    }
  }
  return {
    total: resultados.length,
    aprobados,
    tasa: resultados.length === 0 ? 0 : aprobados / resultados.length,
    deIa: resultados.filter((r) => r.origen === "ia").length,
    dePlantilla: resultados.filter((r) => r.origen === "plantilla").length,
    porTipo,
  };
}

export function formatearReporteResumen(
  resultados: ResultadoCasoResumen[],
  meta: { proveedor: string },
): string {
  const resumen = resumirResumen(resultados);
  const ancho = Math.max(4, ...resultados.map((r) => r.id.length));
  const lineas = [
    `Evals del Resumen semanal — proveedor: ${meta.proveedor}`,
    "",
    `${"CASO".padEnd(ancho)}  RESULTADO  ORIGEN     DETALLE`,
    `${"-".repeat(ancho)}  ---------  ---------  -------`,
  ];
  for (const r of resultados) {
    const detalle = r.aprobado ? "" : r.fallos.map((f) => `[${f.tipo}] ${f.detalle}`).join(" | ");
    lineas.push(
      `${r.id.padEnd(ancho)}  ${(r.aprobado ? "PASA" : "FALLA").padEnd(9)}  ${(r.origen ?? "-").padEnd(9)}  ${detalle}`.trimEnd(),
    );
  }
  lineas.push(
    "",
    `Aprobados: ${resumen.aprobados}/${resumen.total} (${Math.round(resumen.tasa * 100)}%)`,
    `Escrito por el modelo: ${resumen.deIa}/${resumen.total}; por la plantilla (el modelo falló las verificaciones): ${resumen.dePlantilla}/${resumen.total}`,
  );
  const tipos = Object.entries(resumen.porTipo);
  if (tipos.length > 0) {
    lineas.push("", "Fallos por tipo:");
    for (const [tipo, ids] of tipos) lineas.push(`  ${tipo} (${ids.length}): ${ids.join(", ")}`);
  }
  return lineas.join("\n");
}
