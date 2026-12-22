export type CodigoErrorWhatsApp =
  | "token_invalido"
  | "fuera_de_ventana"
  | "plantilla_invalida"
  | "rate_limit"
  | "numero_invalido"
  | "red"
  | "respuesta_invalida"
  | "media_demasiado_grande";

/**
 * Error tipado del proveedor de WhatsApp. El mensaje es siempre texto fijo en español:
 * nunca incluye access tokens, el app secret, números de clientes ni cuerpos de respuesta.
 */
export class ErrorWhatsApp extends Error {
  override readonly name = "ErrorWhatsApp";
  constructor(
    readonly codigo: CodigoErrorWhatsApp,
    mensaje: string,
    readonly status?: number,
    /** Código de error de Meta (p. ej. 131047), si lo hubo. */
    readonly codigoMeta?: number,
  ) {
    super(mensaje);
  }
}

/** Componente de plantilla (header/body/button) tal como lo espera la Cloud API. */
export interface ComponentePlantilla {
  type: "header" | "body" | "button";
  sub_type?: "quick_reply" | "url";
  index?: string;
  parameters: Array<
    | { type: "text"; text: string }
    | { type: "payload"; payload: string }
    | { type: "image" | "document" | "video"; [k: string]: unknown }
  >;
}

export interface EnviarTextoInput {
  accessToken: string;
  phoneNumberId: string;
  /** Destino en E.164 sin "+" (solo dígitos). */
  para: string;
  texto: string;
  /** `wamid` al que se responde (contexto). */
  responderA?: string;
}

export interface EnviarPlantillaInput {
  accessToken: string;
  phoneNumberId: string;
  para: string;
  nombre: string;
  /** Por defecto "es_AR". */
  idioma?: string;
  componentes?: ComponentePlantilla[];
}

export interface MarcarLeidoInput {
  accessToken: string;
  phoneNumberId: string;
  waMessageId: string;
}

export interface DescargarMediaInput {
  accessToken: string;
  mediaId: string;
  maxBytes: number;
}

export interface MediaDescargada {
  bytes: Uint8Array;
  mime: string;
}

export interface NumeroWaba {
  id: string;
  numeroVisible: string;
  nombreVerificado: string | null;
  calidad: string | null;
}

export interface ProveedorWhatsApp {
  nombre: string;
  /** "falso" nunca se disfraza de real. */
  modo: "real" | "falso";
  enviarTexto(input: EnviarTextoInput): Promise<{ waMessageId: string }>;
  enviarPlantilla(input: EnviarPlantillaInput): Promise<{ waMessageId: string }>;
  marcarLeido(input: MarcarLeidoInput): Promise<void>;
  descargarMedia(input: DescargarMediaInput): Promise<MediaDescargada>;
  // Embedded Signup
  intercambiarCodigo(input: {
    code: string;
  }): Promise<{ accessToken: string; expiraEn: number | null }>;
  obtenerNumeros(input: { accessToken: string; wabaId: string }): Promise<NumeroWaba[]>;
  suscribirApp(input: { accessToken: string; wabaId: string }): Promise<void>;
  registrarNumero(input: {
    accessToken: string;
    phoneNumberId: string;
    pin: string;
  }): Promise<void>;
}

// --- Eventos normalizados del webhook ---

export interface MensajeEntrante {
  tipo: "mensaje";
  de: string;
  waMessageId: string;
  timestamp: Date;
  tipoMensaje: "texto" | "audio" | "otros";
  texto?: string;
  mediaId?: string;
  mime?: string;
  nombrePerfil?: string;
  phoneNumberId: string;
}

export type EstadoEnvio = "enviado" | "entregado" | "leido" | "fallido";

export interface EstadoDeEnvio {
  tipo: "estado";
  waMessageId: string;
  estado: EstadoEnvio;
  timestamp?: Date;
  phoneNumberId: string;
  error?: { codigo: number; titulo: string };
}

export type EventoWhatsApp = MensajeEntrante | EstadoDeEnvio;
