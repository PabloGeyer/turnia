import { z } from "zod";
import {
  ErrorPagos,
  type EstadoPago,
  type Pago,
  type ProveedorPagos,
  type TokensMp,
} from "./tipos.js";

export const MP_API = "https://api.mercadopago.com";
export const MP_AUTH = "https://auth.mercadopago.com/authorization";
export const MP_TIMEOUT_MS = 10_000;

export interface OpcionesMercadoPago {
  clientId: string;
  clientSecret: string;
  fetch?: typeof globalThis.fetch;
  timeoutMs?: number;
  /** Para tests/sandbox; por defecto la API productiva (las credenciales de prueba usan la misma URL). */
  baseUrl?: string;
}

// --- Esquemas de respuesta (S3: validar con Zod toda entrada externa) ---

// POST /oauth/token — https://www.mercadopago.com.ar/developers/es/reference/oauth/_oauth_token/post
const TokenSchema = z.object({
  access_token: z.string().min(1),
  refresh_token: z.string().min(1),
  expires_in: z.number().positive(),
  user_id: z.union([z.number(), z.string()]),
  scope: z.string().default(""),
});

// POST /checkout/preferences — https://www.mercadopago.com.ar/developers/es/reference/preferences/_checkout_preferences/post
const PreferenciaSchema = z.object({
  id: z.string().min(1),
  init_point: z.url(),
});

// GET /v1/payments/{id} — https://www.mercadopago.com.ar/developers/es/reference/payments/_payments_id/get
const PagoSchema = z.object({
  id: z.union([z.number(), z.string()]),
  status: z.string(),
  transaction_amount: z.number(),
  external_reference: z.string().nullish(),
  date_approved: z.string().nullish(),
});

// POST /v1/payments/{id}/refunds — https://www.mercadopago.com.ar/developers/es/reference/chargebacks/_payments_id_refunds/post
const ReembolsoSchema = z.object({
  id: z.union([z.number(), z.string()]),
  status: z.string().optional(),
});

const ESTADOS: Record<string, EstadoPago> = {
  pending: "pendiente",
  in_process: "pendiente",
  in_mediation: "pendiente",
  authorized: "pendiente",
  approved: "aprobado",
  rejected: "rechazado",
  cancelled: "cancelado",
  refunded: "reembolsado",
  charged_back: "contracargo",
};

export function mapearEstadoPago(status: string): EstadoPago {
  const e = ESTADOS[status];
  if (!e)
    throw new ErrorPagos(
      "respuesta_invalida",
      "Mercado Pago devolvió un estado de pago desconocido",
    );
  return e;
}

function errorHttp(status: number): ErrorPagos {
  if (status === 401 || status === 403) {
    return new ErrorPagos(
      "token_invalido",
      `Mercado Pago rechazó el token (HTTP ${status})`,
      status,
    );
  }
  if (status === 404)
    return new ErrorPagos("no_encontrado", "Mercado Pago no encontró el recurso", status);
  if (status === 429)
    return new ErrorPagos("rate_limit", "Mercado Pago limitó las solicitudes", status);
  if (status >= 500)
    return new ErrorPagos("red", `Mercado Pago no está disponible (HTTP ${status})`, status);
  return new ErrorPagos("rechazado", `Mercado Pago rechazó la solicitud (HTTP ${status})`, status);
}

/**
 * Cliente de Mercado Pago con `fetch` plano (sin SDK). Doc: https://www.mercadopago.com.ar/developers/es/reference
 * Los errores nunca incluyen tokens, secretos ni cuerpos de respuesta.
 */
export function crearMercadoPago(opciones: OpcionesMercadoPago): ProveedorPagos {
  const hacerFetch = opciones.fetch ?? globalThis.fetch;
  const timeoutMs = opciones.timeoutMs ?? MP_TIMEOUT_MS;
  const base = opciones.baseUrl ?? MP_API;

  async function llamar<T>(
    schema: z.ZodType<T>,
    path: string,
    init: { method: "GET" | "POST"; headers?: Record<string, string>; body?: unknown },
  ): Promise<T> {
    let res: Response;
    try {
      res = await hacerFetch(`${base}${path}`, {
        method: init.method,
        headers: {
          Accept: "application/json",
          ...(init.body !== undefined ? { "Content-Type": "application/json" } : {}),
          ...init.headers,
        },
        ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (e) {
      const timeout = e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError");
      throw new ErrorPagos(
        "red",
        timeout ? "Mercado Pago no respondió a tiempo" : "No se pudo conectar con Mercado Pago",
      );
    }
    if (!res.ok) throw errorHttp(res.status);
    const json: unknown = await res.json().catch(() => undefined);
    const parsed = schema.safeParse(json);
    if (!parsed.success) {
      throw new ErrorPagos(
        "respuesta_invalida",
        "Mercado Pago devolvió una respuesta inesperada",
        res.status,
      );
    }
    return parsed.data;
  }

  function tokens(t: z.infer<typeof TokenSchema>): TokensMp {
    return {
      accessToken: t.access_token,
      refreshToken: t.refresh_token,
      expiraEn: t.expires_in,
      mpUserId: String(t.user_id),
      scope: t.scope,
    };
  }

  return {
    nombre: "mercadopago",
    modo: "real",

    // https://www.mercadopago.com.ar/developers/es/docs/security/oauth/creation
    urlAutorizacion({ clientId, redirectUri, state, codeChallenge }) {
      const u = new URL(MP_AUTH);
      u.searchParams.set("client_id", clientId);
      u.searchParams.set("response_type", "code");
      u.searchParams.set("platform_id", "mp");
      u.searchParams.set("state", state);
      u.searchParams.set("redirect_uri", redirectUri);
      if (codeChallenge) {
        u.searchParams.set("code_challenge", codeChallenge);
        u.searchParams.set("code_challenge_method", "S256");
      }
      return u.toString();
    },

    async intercambiarCodigo({ code, redirectUri, codeVerifier }) {
      const t = await llamar(TokenSchema, "/oauth/token", {
        method: "POST",
        body: {
          client_id: opciones.clientId,
          client_secret: opciones.clientSecret,
          grant_type: "authorization_code",
          code,
          redirect_uri: redirectUri,
          ...(codeVerifier ? { code_verifier: codeVerifier } : {}),
        },
      });
      return tokens(t);
    },

    async refrescarToken({ refreshToken }) {
      const t = await llamar(TokenSchema, "/oauth/token", {
        method: "POST",
        body: {
          client_id: opciones.clientId,
          client_secret: opciones.clientSecret,
          grant_type: "refresh_token",
          refresh_token: refreshToken,
        },
      });
      return tokens(t);
    },

    async crearLinkDePago(i) {
      // Sin `marketplace_fee`: el comerciante cobra el 100% (S9).
      const p = await llamar(PreferenciaSchema, "/checkout/preferences", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${i.accessToken}`,
          "X-Idempotency-Key": i.idempotencyKey,
        },
        body: {
          items: [
            {
              id: i.turnoId,
              title: `Seña: ${i.servicio} en ${i.negocioNombre}`,
              quantity: 1,
              unit_price: i.monto,
              currency_id: "ARS",
            },
          ],
          external_reference: i.externalReference,
          notification_url: i.notificationUrl,
          expires: true,
          expiration_date_to: i.venceAt.toISOString(),
        },
      });
      return { preferenciaId: p.id, url: p.init_point };
    },

    async consultarPago({ accessToken, paymentId }) {
      const p = await llamar(PagoSchema, `/v1/payments/${encodeURIComponent(paymentId)}`, {
        method: "GET",
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      let fecha: Date | null = null;
      if (p.date_approved) {
        fecha = new Date(p.date_approved);
        if (Number.isNaN(fecha.getTime())) {
          throw new ErrorPagos("respuesta_invalida", "Mercado Pago devolvió una fecha inválida");
        }
      }
      const pago: Pago = {
        id: String(p.id),
        estado: mapearEstadoPago(p.status),
        monto: p.transaction_amount,
        externalReference: p.external_reference ?? null,
        fechaAprobacion: fecha,
      };
      return pago;
    },

    async reembolsar({ accessToken, paymentId, idempotencyKey }) {
      // Sin cuerpo = reembolso total.
      const r = await llamar(
        ReembolsoSchema,
        `/v1/payments/${encodeURIComponent(paymentId)}/refunds`,
        {
          method: "POST",
          headers: { Authorization: `Bearer ${accessToken}`, "X-Idempotency-Key": idempotencyKey },
        },
      );
      const estado =
        r.status === "approved" ? "aprobado" : r.status === "rejected" ? "rechazado" : "pendiente";
      return { reembolsoId: String(r.id), estado };
    },
  };
}
