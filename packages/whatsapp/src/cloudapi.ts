import { z } from "zod";
import {
  type CodigoErrorWhatsApp,
  type ComponentePlantilla,
  ErrorWhatsApp,
  type ProveedorWhatsApp,
} from "./tipos.js";

export const GRAPH_HOST = "https://graph.facebook.com";
/**
 * Versión por defecto de la Graph API. Meta publica versiones nuevas cada pocos meses y
 * mantiene cada una ~2 años: https://developers.facebook.com/docs/graph-api/changelog
 * Se sobrescribe con WA_GRAPH_VERSION (ver crearProveedorWhatsAppDesdeEnv).
 */
export const GRAPH_VERSION_POR_DEFECTO = "v23.0";
export const WA_TIMEOUT_MS = 10_000;
export const WA_MEDIA_TIMEOUT_MS = 30_000;

export interface OpcionesCloudApi {
  appId: string;
  appSecret: string;
  graphVersion?: string;
  fetch?: typeof globalThis.fetch;
  timeoutMs?: number;
  mediaTimeoutMs?: number;
  /** Para tests. */
  host?: string;
}

// POST /{phone-number-id}/messages — https://developers.facebook.com/docs/whatsapp/cloud-api/reference/messages
const EnvioSchema = z.object({
  messages: z.array(z.object({ id: z.string().min(1) })).min(1),
});
const ExitoSchema = z.object({ success: z.literal(true) });
// GET /{media-id} — https://developers.facebook.com/docs/whatsapp/cloud-api/reference/media
const MediaSchema = z.object({
  url: z.url(),
  mime_type: z.string().min(1),
  // Meta devuelve file_size como número o como string numérico.
  file_size: z
    .union([z.number().nonnegative(), z.string().regex(/^\d+$/).transform(Number)])
    .optional(),
});

/**
 * Hosts de Meta desde los que se baja media. La doc de la Cloud API
 * (https://developers.facebook.com/docs/whatsapp/cloud-api/reference/media) muestra
 * `https://lookaside.fbsbx.com/whatsapp_business/attachments/...`; el CDN de Meta sirve archivos
 * desde `*.fbcdn.net` y `*.whatsapp.net` (p. ej. `mmg.whatsapp.net`). Cualquier otro host, o
 * http, credenciales en la URL o un puerto distinto de 443, no recibe el Bearer token.
 */
export function esUrlDeMediaDeMeta(valor: string): boolean {
  let u: URL;
  try {
    u = new URL(valor);
  } catch {
    return false;
  }
  if (u.protocol !== "https:" || u.username !== "" || u.password !== "") return false;
  if (u.port !== "" && u.port !== "443") return false;
  const h = u.hostname.toLowerCase();
  return h === "lookaside.fbsbx.com" || h.endsWith(".fbcdn.net") || h.endsWith(".whatsapp.net");
}
// GET /oauth/access_token — https://developers.facebook.com/docs/facebook-login/guides/access-tokens/get-long-lived
const TokenSchema = z.object({
  access_token: z.string().min(1),
  expires_in: z.number().positive().optional(),
});
// GET /{waba-id}/phone_numbers — https://developers.facebook.com/docs/whatsapp/business-management-api/manage-phone-numbers
const NumerosSchema = z.object({
  data: z.array(
    z.object({
      id: z.string().min(1),
      display_phone_number: z.string(),
      verified_name: z.string().optional(),
      quality_rating: z.string().optional(),
    }),
  ),
});
const ErrorMetaSchema = z.object({
  error: z
    .object({ code: z.number().optional(), error_subcode: z.number().optional() })
    .passthrough(),
});

const SOLO_DIGITOS = /^\d{1,32}$/;
const TELEFONO = /^\d{8,15}$/;
const ID_META = /^[A-Za-z0-9_.-]{1,128}$/;

/** Mapa de códigos de error de Meta. https://developers.facebook.com/docs/whatsapp/cloud-api/support/error-codes */
function clasificarMeta(code: number | undefined, status: number): CodigoErrorWhatsApp | undefined {
  if (code === undefined) return undefined;
  if (code === 131047) return "fuera_de_ventana";
  if (code === 190 || code === 102 || code === 10 || (code >= 200 && code <= 299))
    return "token_invalido";
  if ([4, 17, 32, 613, 80007, 130429, 131056].includes(code)) return "rate_limit";
  if (code === 131026 || code === 131021 || code === 131009 || (code === 100 && status === 400))
    return "numero_invalido";
  if (code >= 132000 && code <= 132999) return "plantilla_invalida";
  return undefined;
}

function errorHttp(status: number, cuerpo: unknown): ErrorWhatsApp {
  const meta = ErrorMetaSchema.safeParse(cuerpo);
  const codeMeta = meta.success ? meta.data.error.code : undefined;
  const codigo = clasificarMeta(codeMeta, status);
  const sufijo = codeMeta !== undefined ? `, código ${codeMeta}` : "";
  const msj = (t: string) => `${t} (HTTP ${status}${sufijo})`;
  if (codigo === "fuera_de_ventana")
    return new ErrorWhatsApp(
      codigo,
      msj("Fuera de la ventana de 24 h: hay que usar una plantilla"),
      status,
      codeMeta,
    );
  if (codigo === "token_invalido")
    return new ErrorWhatsApp(codigo, msj("WhatsApp rechazó el token"), status, codeMeta);
  if (codigo === "rate_limit")
    return new ErrorWhatsApp(codigo, msj("WhatsApp limitó las solicitudes"), status, codeMeta);
  if (codigo === "numero_invalido")
    return new ErrorWhatsApp(codigo, msj("WhatsApp rechazó el número"), status, codeMeta);
  if (codigo === "plantilla_invalida")
    return new ErrorWhatsApp(codigo, msj("WhatsApp rechazó la plantilla"), status, codeMeta);
  if (status === 401 || status === 403)
    return new ErrorWhatsApp("token_invalido", msj("WhatsApp rechazó el token"), status, codeMeta);
  if (status === 429)
    return new ErrorWhatsApp(
      "rate_limit",
      msj("WhatsApp limitó las solicitudes"),
      status,
      codeMeta,
    );
  if (status >= 500)
    return new ErrorWhatsApp("red", msj("WhatsApp no está disponible"), status, codeMeta);
  return new ErrorWhatsApp(
    "respuesta_invalida",
    msj("WhatsApp rechazó la solicitud"),
    status,
    codeMeta,
  );
}

function validarId(valor: string, re: RegExp, codigo: CodigoErrorWhatsApp, que: string): void {
  if (!re.test(valor)) throw new ErrorWhatsApp(codigo, `${que} con formato inválido`);
}

/**
 * Cliente de la WhatsApp Cloud API (Graph API) con `fetch` plano. Los errores nunca incluyen
 * tokens, el app secret, números de teléfono ni cuerpos de respuesta.
 */
export function crearWhatsAppCloudApi(opciones: OpcionesCloudApi): ProveedorWhatsApp {
  const hacerFetch = opciones.fetch ?? globalThis.fetch;
  const timeoutMs = opciones.timeoutMs ?? WA_TIMEOUT_MS;
  const mediaTimeoutMs = opciones.mediaTimeoutMs ?? WA_MEDIA_TIMEOUT_MS;
  const version = opciones.graphVersion ?? GRAPH_VERSION_POR_DEFECTO;
  const base = `${opciones.host ?? GRAPH_HOST}/${version}`;

  async function pedir(
    url: string,
    init: { method: "GET" | "POST"; accessToken?: string; body?: unknown; form?: URLSearchParams },
    timeout: number,
  ): Promise<Response> {
    let res: Response;
    try {
      res = await hacerFetch(url, {
        method: init.method,
        headers: {
          Accept: "application/json",
          ...(init.accessToken ? { Authorization: `Bearer ${init.accessToken}` } : {}),
          ...(init.body !== undefined ? { "Content-Type": "application/json" } : {}),
          ...(init.form ? { "Content-Type": "application/x-www-form-urlencoded" } : {}),
        },
        ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
        ...(init.form ? { body: init.form.toString() } : {}),
        signal: AbortSignal.timeout(timeout),
      });
    } catch (e) {
      const timeoutErr =
        e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError");
      throw new ErrorWhatsApp(
        "red",
        timeoutErr ? "WhatsApp no respondió a tiempo" : "No se pudo conectar con WhatsApp",
      );
    }
    if (!res.ok) {
      const cuerpo: unknown = await res.json().catch(() => undefined);
      throw errorHttp(res.status, cuerpo);
    }
    return res;
  }

  async function llamar<T>(
    schema: z.ZodType<T>,
    path: string,
    init: { method: "GET" | "POST"; accessToken?: string; body?: unknown; form?: URLSearchParams },
  ): Promise<T> {
    const res = await pedir(`${base}${path}`, init, timeoutMs);
    const json: unknown = await res.json().catch(() => undefined);
    const parsed = schema.safeParse(json);
    if (!parsed.success) {
      throw new ErrorWhatsApp(
        "respuesta_invalida",
        "WhatsApp devolvió una respuesta inesperada",
        res.status,
      );
    }
    return parsed.data;
  }

  async function enviar(
    accessToken: string,
    phoneNumberId: string,
    para: string,
    resto: Record<string, unknown>,
  ) {
    validarId(phoneNumberId, SOLO_DIGITOS, "respuesta_invalida", "El phone number id");
    validarId(para, TELEFONO, "numero_invalido", "El número de destino");
    const r = await llamar(EnvioSchema, `/${phoneNumberId}/messages`, {
      method: "POST",
      accessToken,
      body: { messaging_product: "whatsapp", recipient_type: "individual", to: para, ...resto },
    });
    return { waMessageId: r.messages[0]?.id ?? "" };
  }

  return {
    nombre: "whatsapp-cloud-api",
    modo: "real",

    enviarTexto({ accessToken, phoneNumberId, para, texto, responderA }) {
      return enviar(accessToken, phoneNumberId, para, {
        type: "text",
        text: { body: texto, preview_url: false },
        ...(responderA ? { context: { message_id: responderA } } : {}),
      });
    },

    enviarPlantilla({ accessToken, phoneNumberId, para, nombre, idioma, componentes }) {
      return enviar(accessToken, phoneNumberId, para, {
        type: "template",
        template: {
          name: nombre,
          language: { code: idioma ?? "es_AR" },
          ...(componentes?.length
            ? { components: componentes satisfies ComponentePlantilla[] }
            : {}),
        },
      });
    },

    async marcarLeido({ accessToken, phoneNumberId, waMessageId }) {
      validarId(phoneNumberId, SOLO_DIGITOS, "respuesta_invalida", "El phone number id");
      await llamar(ExitoSchema, `/${phoneNumberId}/messages`, {
        method: "POST",
        accessToken,
        body: { messaging_product: "whatsapp", status: "read", message_id: waMessageId },
      });
    },

    async descargarMedia({ accessToken, mediaId, maxBytes }) {
      validarId(mediaId, SOLO_DIGITOS, "respuesta_invalida", "El media id");
      const meta = await llamar(MediaSchema, `/${mediaId}`, { method: "GET", accessToken });
      const demasiado = () =>
        new ErrorWhatsApp(
          "media_demasiado_grande",
          `El archivo supera el máximo de ${maxBytes} bytes`,
        );
      if (meta.file_size !== undefined && meta.file_size > maxBytes) throw demasiado();
      // La URL de descarga también exige el Bearer token: solo se manda a hosts de Meta por https.
      if (!esUrlDeMediaDeMeta(meta.url)) {
        throw new ErrorWhatsApp(
          "respuesta_invalida",
          "WhatsApp devolvió una URL de descarga no reconocida",
        );
      }
      const res = await pedir(meta.url, { method: "GET", accessToken }, mediaTimeoutMs);
      const declarado = Number(res.headers.get("content-length"));
      if (Number.isFinite(declarado) && declarado > maxBytes) {
        await res.body?.cancel().catch(() => undefined);
        throw demasiado();
      }
      const reader = res.body?.getReader();
      if (!reader)
        throw new ErrorWhatsApp("respuesta_invalida", "WhatsApp devolvió un archivo vacío");
      const partes: Uint8Array[] = [];
      let total = 0;
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          total += value.byteLength;
          if (total > maxBytes) {
            await reader.cancel().catch(() => undefined);
            throw demasiado();
          }
          partes.push(value);
        }
      } catch (e) {
        if (e instanceof ErrorWhatsApp) throw e;
        throw new ErrorWhatsApp("red", "Se cortó la descarga del archivo de WhatsApp");
      }
      const bytes = new Uint8Array(total);
      let off = 0;
      for (const p of partes) {
        bytes.set(p, off);
        off += p.byteLength;
      }
      return { bytes, mime: meta.mime_type };
    },

    // Embedded Signup: https://developers.facebook.com/docs/whatsapp/embedded-signup/implementation
    async intercambiarCodigo({ code }) {
      const t = await llamar(TokenSchema, "/oauth/access_token", {
        method: "POST",
        form: new URLSearchParams({
          client_id: opciones.appId,
          client_secret: opciones.appSecret,
          code,
        }),
      });
      return { accessToken: t.access_token, expiraEn: t.expires_in ?? null };
    },

    async obtenerNumeros({ accessToken, wabaId }) {
      validarId(wabaId, ID_META, "respuesta_invalida", "El WABA id");
      const r = await llamar(
        NumerosSchema,
        `/${wabaId}/phone_numbers?fields=id,display_phone_number,verified_name,quality_rating`,
        { method: "GET", accessToken },
      );
      return r.data.map((n) => ({
        id: n.id,
        numeroVisible: n.display_phone_number,
        nombreVerificado: n.verified_name ?? null,
        calidad: n.quality_rating ?? null,
      }));
    },

    async suscribirApp({ accessToken, wabaId }) {
      validarId(wabaId, ID_META, "respuesta_invalida", "El WABA id");
      await llamar(ExitoSchema, `/${wabaId}/subscribed_apps`, { method: "POST", accessToken });
    },

    async registrarNumero({ accessToken, phoneNumberId, pin }) {
      validarId(phoneNumberId, SOLO_DIGITOS, "respuesta_invalida", "El phone number id");
      await llamar(ExitoSchema, `/${phoneNumberId}/register`, {
        method: "POST",
        accessToken,
        body: { messaging_product: "whatsapp", pin },
      });
    },
  };
}
