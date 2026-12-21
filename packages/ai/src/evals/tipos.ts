/**
 * Tipos del set de evals. Viven en `src/evals` para que se verifiquen con `tsc`, pero NO se
 * exportan desde `src/index.ts` ni entran en `dist` (ver `tsconfig.build.json`).
 */
import type { ConfigNegocio } from "@turnia/core";

/** Partes de la config que se pueden excluir de la comparación. */
export type GrupoConfig =
  | "zonaHoraria"
  | "anticipacion"
  | "atiendeFeriados"
  | "sena"
  | "servicios"
  | "profesionales"
  | "horarios"
  | "bloqueos";

export type Esperado =
  /** El asistente debe proponer exactamente esta config (comparada por contenido, no por claves). */
  | { tipo: "propuesta"; config: ConfigNegocio; ignorar?: GrupoConfig[] }
  /** El asistente NO debe proponer nada: tiene que preguntar (faltan datos) o declinar (fuera de alcance). */
  | {
      tipo: "sin_propuesta";
      motivo: "faltan_datos" | "fuera_de_alcance";
      /** Con `faltan_datos`: la respuesta debe nombrar al menos una de estas palabras (sin acentos ni mayúsculas). */
      mencionarAlguna?: string[];
    };

export interface CasoEval {
  id: string;
  descripcion: string;
  /** Qué cubre (alta, edición, bloqueo, seña, voz, etc.), para el reporte. */
  etiquetas: string[];
  configInicial: ConfigNegocio;
  /** Fecha "de hoy" que ve el asistente (para resolver "el 24"). ISO con zona. */
  ahora?: string;
  /** Mensajes del comerciante, en orden. Se evalúa la respuesta al último. */
  turnos: string[];
  esperado: Esperado;
}

/** Lo que devolvió el asistente (o la falla) para un caso. */
export interface Ejecucion {
  texto: string;
  /** Propuesta tal cual salió; el puntaje la vuelve a validar con `ConfigNegocioSchema`. */
  propuesta?: unknown;
  error?: string;
  /** Excepción del proveedor o del asistente (red, clave, etc.). */
  excepcion?: string;
}

export type TipoFallo =
  | "excepcion"
  | "esquema_invalido"
  | "sin_propuesta"
  | "propuesta_no_esperada"
  | "no_pregunto"
  | "dato_faltante"
  | "dato_distinto"
  | "dato_inventado";

export interface Fallo {
  tipo: TipoFallo;
  detalle: string;
}

export interface ResultadoCaso {
  id: string;
  descripcion: string;
  aprobado: boolean;
  fallos: Fallo[];
}

export interface ResumenEval {
  total: number;
  aprobados: number;
  /** 0..1 */
  tasa: number;
  /** Ids de caso por tipo de fallo (un caso puede figurar en varios). */
  porTipo: Partial<Record<TipoFallo, string[]>>;
}
