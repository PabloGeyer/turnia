/** Contratos de proveedor: el asistente depende de estas interfaces, nunca de un SDK concreto. */

export type ModoProveedor = "real" | "falso";

export interface LlamadaHerramienta {
  id: string;
  nombre: string;
  /** Argumentos tal cual los escribió el modelo: son entrada externa, hay que validarlos. */
  args: unknown;
}

export interface ResultadoHerramienta {
  id: string;
  nombre: string;
  resultado: string;
}

export type MensajeLLM =
  | { rol: "usuario"; texto: string }
  | { rol: "asistente"; texto: string; llamadas?: LlamadaHerramienta[] }
  | { rol: "herramienta"; resultados: ResultadoHerramienta[] };

export interface DefinicionHerramienta {
  nombre: string;
  descripcion: string;
  /** JSON Schema del objeto de argumentos. */
  parametros: Record<string, unknown>;
}

export interface SolicitudLLM {
  sistema: string;
  mensajes: MensajeLLM[];
  herramientas?: DefinicionHerramienta[];
  signal?: AbortSignal;
}

export interface RespuestaLLM {
  texto: string;
  llamadas: LlamadaHerramienta[];
}

export type EventoLLM =
  | { tipo: "texto"; delta: string }
  | { tipo: "llamada"; llamada: LlamadaHerramienta };

export interface ProveedorLLM {
  readonly nombre: string;
  readonly modo: ModoProveedor;
  /** Un turno del modelo; no ejecuta herramientas: devuelve las llamadas pedidas. */
  generar(solicitud: SolicitudLLM): Promise<RespuestaLLM>;
  /** Igual que `generar` pero emitiendo el texto a medida que llega. */
  transmitir(solicitud: SolicitudLLM): AsyncIterable<EventoLLM>;
}

export interface ProveedorSTT {
  readonly nombre: string;
  readonly modo: ModoProveedor;
  transcribir(audio: Uint8Array, mime: string): Promise<string>;
}

/** Falla de un proveedor externo. El mensaje nunca incluye claves ni encabezados. */
export class ErrorProveedor extends Error {
  override readonly name = "ErrorProveedor";
  constructor(
    readonly proveedor: string,
    mensaje: string,
    readonly estado?: number,
  ) {
    super(mensaje);
  }
}

/** Saca cualquier aparición de la clave de un texto. */
export function ocultarClave(texto: string, clave: string): string {
  return clave.length > 0 ? texto.split(clave).join("[clave oculta]") : texto;
}
