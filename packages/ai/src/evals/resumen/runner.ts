/**
 * Runner de los evals del resumen semanal. Sin DEEPSEEK_API_KEY no corre nada y sale con 0 diciéndolo:
 * jamás informa una tasa que no midió.
 */
import { writeFile } from "node:fs/promises";
import { crearProveedoresDesdeEnv, type Proveedores } from "../../proveedores.js";
import { CASOS_RESUMEN, VERSION_DATASET_RESUMEN } from "./casos.js";
import { ejecutarTodosResumen } from "./ejecutar.js";
import { formatearReporteResumen, resumirResumen } from "./puntaje.js";

export const MENSAJE_SIN_CLAVE_RESUMEN =
  "Sin DEEPSEEK_API_KEY: los evals del resumen semanal reales no se corrieron";

export interface OpcionesRunnerResumen {
  env?: Record<string, string | undefined>;
  /** Filtro por id (substring). */
  caso?: string;
  json?: string;
  proveedores?: Proveedores;
  log?: (linea: string) => void;
  error?: (linea: string) => void;
}

export async function correrEvalsResumen(opciones: OpcionesRunnerResumen = {}): Promise<number> {
  const log = opciones.log ?? console.log;
  const error = opciones.error ?? console.error;
  const proveedores = opciones.proveedores ?? crearProveedoresDesdeEnv(opciones.env);

  if (proveedores.llm.modo !== "real") {
    log(MENSAJE_SIN_CLAVE_RESUMEN);
    log(
      `Hay ${CASOS_RESUMEN.length} casos del resumen semanal (dataset v${VERSION_DATASET_RESUMEN}). Definí DEEPSEEK_API_KEY para medir si DeepSeek alcanza.`,
    );
    log(
      "El smoke de CI (pnpm --filter @turnia/ai test) solo valida el dataset y el puntaje con un modelo guionado: no mide ningún modelo.",
    );
    return 0;
  }

  const casos = opciones.caso
    ? CASOS_RESUMEN.filter((c) => c.id.includes(opciones.caso ?? ""))
    : CASOS_RESUMEN;
  if (casos.length === 0) {
    error(`Ningún caso del resumen semanal coincide con «${opciones.caso}»`);
    return 1;
  }
  const llm = proveedores.llm;
  log(`Corriendo ${casos.length} casos del resumen semanal contra ${llm.nombre}…`);
  const resultados = await ejecutarTodosResumen(
    casos,
    () => llm,
    (r) => log(`  ${r.aprobado ? "PASA " : "FALLA"} ${r.id}`),
  );
  log("");
  log(formatearReporteResumen(resultados, { proveedor: llm.nombre }));
  if (opciones.json) {
    const salida = {
      version: VERSION_DATASET_RESUMEN,
      proveedor: llm.nombre,
      fecha: new Date().toISOString(),
      resumen: resumirResumen(resultados),
      resultados,
    };
    await writeFile(opciones.json, `${JSON.stringify(salida, null, 2)}\n`);
    log(`\nResultados guardados en ${opciones.json}`);
  }
  return 0;
}
