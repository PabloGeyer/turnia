import {
  type CodigoErrorWhatsApp,
  type ComponentePlantilla,
  ErrorWhatsApp,
  type EventoWhatsApp,
  type MediaDescargada,
  type NumeroWaba,
  type ProveedorWhatsApp,
} from "./tipos.js";

export type EnvioSaliente =
  | {
      tipo: "texto";
      phoneNumberId: string;
      para: string;
      texto: string;
      responderA?: string;
      waMessageId: string;
    }
  | {
      tipo: "plantilla";
      phoneNumberId: string;
      para: string;
      nombre: string;
      idioma: string;
      componentes: ComponentePlantilla[];
      waMessageId: string;
    }
  | { tipo: "leido"; phoneNumberId: string; waMessageId: string };

export type MetodoWhatsApp = keyof Omit<ProveedorWhatsApp, "nombre" | "modo">;

export interface ProveedorWhatsAppFalso extends ProveedorWhatsApp {
  modo: "falso";
  /** Todo lo que el bot "envió", en orden. */
  readonly outbox: ReadonlyArray<EnvioSaliente>;
  /** Eventos entrantes guionados (en orden de llegada). */
  readonly entrantes: ReadonlyArray<EventoWhatsApp>;
  /** Guioniza un evento entrante (para tests/simulación). */
  encolarEntrante(evento: EventoWhatsApp): void;
  /** Devuelve y vacía los entrantes pendientes. */
  tomarEntrantes(): EventoWhatsApp[];
  /** Registra un archivo descargable por `mediaId`. */
  registrarMedia(mediaId: string, bytes: Uint8Array, mime: string): void;
  /** Números que devuelve `obtenerNumeros`. */
  definirNumeros(numeros: NumeroWaba[]): void;
  /**
   * Hace fallar los métodos con el código dado (todos, o solo los de `soloEn`);
   * `null` quita la falla.
   */
  fallarCon(codigo: CodigoErrorWhatsApp | null, soloEn?: MetodoWhatsApp[]): void;
}

const MENSAJES: Record<CodigoErrorWhatsApp, string> = {
  token_invalido: "WhatsApp simulado: token inválido",
  fuera_de_ventana: "WhatsApp simulado: fuera de la ventana de 24 h",
  plantilla_invalida: "WhatsApp simulado: plantilla inválida",
  rate_limit: "WhatsApp simulado: límite de solicitudes",
  numero_invalido: "WhatsApp simulado: número inválido",
  red: "WhatsApp simulado: error de red",
  respuesta_invalida: "WhatsApp simulado: respuesta inválida",
  media_demasiado_grande: "WhatsApp simulado: archivo demasiado grande",
};

/** Proveedor en memoria, sin red. Código "invalido" en `intercambiarCodigo` falla con token_invalido. */
export function crearProveedorWhatsAppFalso(): ProveedorWhatsAppFalso {
  let seq = 0;
  const outbox: EnvioSaliente[] = [];
  let entrantes: EventoWhatsApp[] = [];
  const medias = new Map<string, MediaDescargada>();
  let numeros: NumeroWaba[] = [
    {
      id: "falso-phone-1",
      numeroVisible: "+54 9 11 0000-0000",
      nombreVerificado: "Negocio de prueba",
      calidad: "GREEN",
    },
  ];
  let falla: { codigo: CodigoErrorWhatsApp; soloEn?: MetodoWhatsApp[] } | null = null;

  const chequear = (metodo: MetodoWhatsApp) => {
    if (falla && (!falla.soloEn || falla.soloEn.includes(metodo)))
      throw new ErrorWhatsApp(falla.codigo, MENSAJES[falla.codigo]);
  };
  const nuevoId = () => `wamid.falso-${++seq}`;

  return {
    nombre: "whatsapp-falso",
    modo: "falso",
    get outbox() {
      return outbox;
    },
    get entrantes() {
      return entrantes;
    },
    encolarEntrante: (e) => void entrantes.push(e),
    tomarEntrantes() {
      const r = entrantes;
      entrantes = [];
      return r;
    },
    registrarMedia: (id, bytes, mime) => void medias.set(id, { bytes, mime }),
    definirNumeros(n) {
      numeros = n;
    },
    fallarCon(codigo, soloEn) {
      falla = codigo ? { codigo, ...(soloEn ? { soloEn } : {}) } : null;
    },

    async enviarTexto({ phoneNumberId, para, texto, responderA }) {
      chequear("enviarTexto");
      const waMessageId = nuevoId();
      outbox.push({
        tipo: "texto",
        phoneNumberId,
        para,
        texto,
        ...(responderA ? { responderA } : {}),
        waMessageId,
      });
      return { waMessageId };
    },
    async enviarPlantilla({ phoneNumberId, para, nombre, idioma, componentes }) {
      chequear("enviarPlantilla");
      const waMessageId = nuevoId();
      outbox.push({
        tipo: "plantilla",
        phoneNumberId,
        para,
        nombre,
        idioma: idioma ?? "es_AR",
        componentes: componentes ?? [],
        waMessageId,
      });
      return { waMessageId };
    },
    async marcarLeido({ phoneNumberId, waMessageId }) {
      chequear("marcarLeido");
      outbox.push({ tipo: "leido", phoneNumberId, waMessageId });
    },
    async descargarMedia({ mediaId, maxBytes }) {
      chequear("descargarMedia");
      const m = medias.get(mediaId);
      if (!m) throw new ErrorWhatsApp("respuesta_invalida", "WhatsApp simulado: media inexistente");
      if (m.bytes.byteLength > maxBytes)
        throw new ErrorWhatsApp("media_demasiado_grande", MENSAJES.media_demasiado_grande);
      return m;
    },
    async intercambiarCodigo({ code }) {
      chequear("intercambiarCodigo");
      if (code === "invalido") throw new ErrorWhatsApp("token_invalido", MENSAJES.token_invalido);
      return { accessToken: `falso-business-token-${++seq}`, expiraEn: null };
    },
    async obtenerNumeros() {
      chequear("obtenerNumeros");
      return numeros;
    },
    async suscribirApp() {
      chequear("suscribirApp");
    },
    async registrarNumero() {
      chequear("registrarNumero");
    },
  };
}

/** Arma un body de webhook estilo Meta para un evento normalizado (round-trip con `parsearWebhook`). */
export function cuerpoWebhookDe(evento: EventoWhatsApp): unknown {
  const metadata = { display_phone_number: "0", phone_number_id: evento.phoneNumberId };
  if (evento.tipo === "estado") {
    const estados = {
      enviado: "sent",
      entregado: "delivered",
      leido: "read",
      fallido: "failed",
    } as const;
    return envoltorio({
      metadata,
      statuses: [
        {
          id: evento.waMessageId,
          status: estados[evento.estado],
          ...(evento.timestamp
            ? { timestamp: String(Math.floor(evento.timestamp.getTime() / 1000)) }
            : {}),
          ...(evento.error
            ? { errors: [{ code: evento.error.codigo, title: evento.error.titulo }] }
            : {}),
        },
      ],
    });
  }
  const msg: Record<string, unknown> = {
    from: evento.de,
    id: evento.waMessageId,
    timestamp: String(Math.floor(evento.timestamp.getTime() / 1000)),
  };
  if (evento.tipoMensaje === "texto")
    Object.assign(msg, { type: "text", text: { body: evento.texto ?? "" } });
  else if (evento.tipoMensaje === "audio")
    Object.assign(msg, { type: "audio", audio: { id: evento.mediaId, mime_type: evento.mime } });
  else Object.assign(msg, { type: "sticker" });
  return envoltorio({
    metadata,
    ...(evento.nombrePerfil
      ? { contacts: [{ wa_id: evento.de, profile: { name: evento.nombrePerfil } }] }
      : {}),
    messages: [msg],
  });
}

function envoltorio(value: Record<string, unknown>) {
  return {
    object: "whatsapp_business_account",
    entry: [
      {
        id: "falso-waba",
        changes: [{ field: "messages", value: { messaging_product: "whatsapp", ...value } }],
      },
    ],
  };
}
