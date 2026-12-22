/**
 * Runner de los evals del bot. Sin DEEPSEEK_API_KEY no corre nada y sale con 0 diciéndolo:
 * jamás informa una tasa que no midió.
 */
import { writeFile } from "node:fs/promises";
import { crearProveedoresDesdeEnv, type Proveedores } from "../../proveedores.js";
import { CASOS_BOT, VERSION_DATASET_BOT } from "./casos.js";
import { ejecutarTodosBot } from "./ejecutar.js";
import { formatearReporteBot, resumirBot } from "./puntaje.js";

export const MENSAJE_SIN_CLAVE_BOT =
  "Sin DEEPSEEK_API_KEY: los evals del bot reales no se corrieron";

export interface OpcionesRunnerBot {
  env?: Record<string, string | undefined>;
  /** Filtro por id (substring). */
  caso?: string;
  /** Ruta donde guardar los resultados en JSON. */
  json?: string;
  proveedores?: Proveedores;
  log?: (linea: string) => void;
  error?: (linea: string) => void;
}

export async function correrEvalsBot(opciones: OpcionesRunnerBot = {}): Promise<number> {
  const log = opciones.log ?? console.log;
  const error = opciones.error ?? console.error;
  const proveedores = opciones.proveedores ?? crearProveedoresDesdeEnv(opciones.env);

  if (proveedores.llm.modo !== "real") {
    log(MENSAJE_SIN_CLAVE_BOT);
    log(
      `Hay ${CASOS_BOT.length} casos del bot (dataset v${VERSION_DATASET_BOT}). Definí DEEPSEEK_API_KEY para medir si DeepSeek alcanza.`,
    );
    log(
      "El smoke de CI (pnpm --filter @turnia/ai test) solo valida el dataset y el puntaje con un modelo guionado: no mide ningún modelo.",
    );
    return 0;
  }

  const casos = opciones.caso
    ? CASOS_BOT.filter((c) => c.id.includes(opciones.caso ?? ""))
    : CASOS_BOT;
  if (casos.length === 0) {
    error(`Ningún caso del bot coincide con «${opciones.caso}»`);
    return 1;
  }
  const llm = proveedores.llm;
  log(`Corriendo ${casos.length} casos del bot contra ${llm.nombre}…`);
  const resultados = await ejecutarTodosBot(
    casos,
    () => llm,
    (r) => log(`  ${r.aprobado ? "PASA " : "FALLA"} ${r.id}`),
  );
  log("");
  log(formatearReporteBot(resultados, { proveedor: llm.nombre }));
  if (opciones.json) {
    const salida = {
      version: VERSION_DATASET_BOT,
      proveedor: llm.nombre,
      fecha: new Date().toISOString(),
      resumen: resumirBot(resultados),
      resultados,
    };
    await writeFile(opciones.json, `${JSON.stringify(salida, null, 2)}\n`);
    log(`\nResultados guardados en ${opciones.json}`);
  }
  return 0;
}
