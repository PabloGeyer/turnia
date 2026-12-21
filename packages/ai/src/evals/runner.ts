/**
 * Lógica del runner de evals (el punto de entrada es `run.ts`).
 * Usa `crearProveedoresDesdeEnv()`. Sin DEEPSEEK_API_KEY no corre nada y sale con 0 diciéndolo:
 * jamás informa una tasa de aciertos que no midió (S6).
 */
import { writeFile } from "node:fs/promises";
import { crearProveedoresDesdeEnv, type Proveedores } from "../proveedores.js";
import { CASOS, VERSION_DATASET } from "./casos.js";
import { ejecutarTodos } from "./ejecutar.js";
import { formatearReporte, resumir } from "./puntaje.js";

export const MENSAJE_SIN_CLAVE = "Sin DEEPSEEK_API_KEY: los evals reales no se corrieron";

function opcion(args: string[], nombre: string): string | undefined {
  const i = args.indexOf(nombre);
  if (i === -1) return undefined;
  const valor = args[i + 1];
  if (valor === undefined || valor.startsWith("--")) {
    throw new Error(`Falta el valor de ${nombre}`);
  }
  return valor;
}

export interface OpcionesRunner {
  env?: Record<string, string | undefined>;
  args?: string[];
  /** Para tests: reemplaza a `crearProveedoresDesdeEnv`. */
  proveedores?: Proveedores;
  log?: (linea: string) => void;
  error?: (linea: string) => void;
}

/** Devuelve el código de salida. Sin clave de DeepSeek devuelve 0 sin correr ni medir nada. */
export async function correrEvals(opciones: OpcionesRunner = {}): Promise<number> {
  const args = opciones.args ?? [];
  const log = opciones.log ?? console.log;
  const error = opciones.error ?? console.error;
  const proveedores = opciones.proveedores ?? crearProveedoresDesdeEnv(opciones.env);

  if (proveedores.llm.modo !== "real") {
    log(MENSAJE_SIN_CLAVE);
    log(
      `Hay ${CASOS.length} casos (dataset v${VERSION_DATASET}). Definí DEEPSEEK_API_KEY para medir si DeepSeek alcanza.`,
    );
    log(
      "El smoke de CI (pnpm --filter @turnia/ai test) solo valida el dataset y el puntaje con un modelo falso: no mide ningún modelo.",
    );
    return 0;
  }

  const filtro = opcion(args, "--caso");
  const casos = filtro ? CASOS.filter((c) => c.id.includes(filtro)) : CASOS;
  if (casos.length === 0) {
    error(`Ningún caso coincide con «${filtro}»`);
    return 1;
  }

  const llm = proveedores.llm;
  log(`Corriendo ${casos.length} casos contra ${llm.nombre}…`);
  const resultados = await ejecutarTodos(
    casos,
    () => llm,
    (r) => log(`  ${r.aprobado ? "PASA " : "FALLA"} ${r.id}`),
  );
  log("");
  log(formatearReporte(resultados, { proveedor: llm.nombre }));

  const destino = opcion(args, "--json");
  if (destino) {
    const salida = {
      version: VERSION_DATASET,
      proveedor: llm.nombre,
      fecha: new Date().toISOString(),
      resumen: resumir(resultados),
      resultados,
    };
    await writeFile(destino, `${JSON.stringify(salida, null, 2)}\n`);
    log(`\nResultados guardados en ${destino}`);
  }
  return 0;
}
