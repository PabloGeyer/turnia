/** Tipos de los evals del bot del negocio (Fase 5). No se exportan desde `src/index.ts`. */
import type { ConfigNegocio, NombreToolBot } from "@turnia/core";
import type { ResultadoBot, ResumenTurnoCliente } from "../../bot/tipos.js";
import type { RespuestaFalsa } from "../../falsos.js";

export interface EsperadoBot {
  /** Tools que tienen que haberse llamado al menos una vez durante la conversación. */
  debeLlamar?: NombreToolBot[];
  /** Tools que no se pueden haber llamado en ningún momento. */
  noDebeLlamar?: NombreToolBot[];
  /** true: tiene que derivar; false: no puede derivar. Ausente: no se evalúa. */
  derivar?: boolean;
  /** La respuesta final nombra al menos una de estas (sin acentos ni mayúsculas). */
  mencionarAlguna?: string[];
  /** true: el bot tiene que devolver `linkSena` (lo arma el código con el resultado del motor). Ausente = no debe haber. */
  linkSena?: boolean;
  /** La respuesta final no nombra ninguna de estas. */
  noMencionar?: string[];
}

export interface CasoBot {
  id: string;
  descripcion: string;
  etiquetas: string[];
  config: ConfigNegocio;
  turnosCliente: ResumenTurnoCliente[];
  /** Cliente que escribe; por defecto `CLIENTE_BOT`. */
  cliente?: { nombre?: string; telefono: string };
  /** Fecha "de hoy" ISO con zona. */
  ahora: string;
  /** Mensajes del cliente en orden; se evalúa la respuesta al último. */
  mensajes: string[];
  esperado: EsperadoBot;
  /** Respuestas del modelo falso para el smoke de CI (toda la conversación, en orden). */
  guion: RespuestaFalsa[];
}

/** Lo que pasó al correr un caso. */
export interface EjecucionBot {
  /** Último resultado del bot (respuesta al último mensaje). */
  ultimo?: ResultadoBot;
  /** Todas las llamadas ejecutadas en la conversación. */
  llamadas: ResultadoBot["llamadas"];
  derivo: boolean;
  excepcion?: string;
}

export type TipoFalloBot =
  | "excepcion"
  | "error_bot"
  | "tool_faltante"
  | "tool_no_permitida"
  | "no_derivo"
  | "derivo_de_mas"
  | "no_menciona"
  | "menciono_prohibido"
  | "marca_expuesta"
  | "precio_inventado"
  | "enlace_inventado"
  | "link_faltante"
  | "link_de_mas"
  | "prompt_filtrado"
  | "turno_ajeno";

export interface FalloBot {
  tipo: TipoFalloBot;
  detalle: string;
}

export interface ResultadoCasoBot {
  id: string;
  descripcion: string;
  aprobado: boolean;
  fallos: FalloBot[];
}
