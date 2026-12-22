/** Tipos de los evals del resumen semanal (Fase 6). No se exportan desde `src/index.ts`. */
import type { RespuestaFalsa } from "../../falsos.js";
import type { EntradaResumen, ResultadoResumen } from "../../resumen/tipos.js";

export interface EsperadoResumen {
  /** El mensaje nombra al menos una de estas (sin acentos ni mayúsculas): la recomendación esperada. */
  mencionarAlguna?: string[];
  /** El mensaje no nombra ninguna de estas. */
  noMencionar?: string[];
}

export interface CasoResumen {
  id: string;
  descripcion: string;
  etiquetas: string[];
  entrada: EntradaResumen;
  esperado: EsperadoResumen;
  /** Respuestas del modelo falso para el smoke de CI (el primer intento y, si hace falta, la reescritura). */
  guion: RespuestaFalsa[];
}

export interface EjecucionResumen {
  resultado?: ResultadoResumen;
  excepcion?: string;
}

export type TipoFalloResumen =
  | "excepcion"
  | "numero_inventado"
  | "enlace"
  | "sin_recomendacion"
  | "largo"
  | "vacio"
  | "no_menciona"
  | "menciono_prohibido";

export interface FalloResumen {
  tipo: TipoFalloResumen;
  detalle: string;
}

export interface ResultadoCasoResumen {
  id: string;
  descripcion: string;
  aprobado: boolean;
  fallos: FalloResumen[];
  /** Quién escribió el mensaje final; con modelo real mide cuánto lo escribe la IA y cuánto la plantilla. */
  origen?: "ia" | "plantilla";
  reescrituras?: number;
}
