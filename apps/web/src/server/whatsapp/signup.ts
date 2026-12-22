import { cifrarToken } from "@turnia/core";
import { ErrorWhatsApp, type ProveedorWhatsApp } from "@turnia/whatsapp";
import { z } from "zod";
import type { ContextoAsistente } from "../asistente/contexto";
import { leerCuerpoLimitado } from "../asistente/cuerpo";
import { origenPermitido } from "../asistente/origen";
import type { RegistroUsados } from "../pagos/estado-oauth";
import { WaCuentaError, type WaCuentaNueva } from "./cuenta";
import {
  COOKIE_SIGNUP,
  crearEstadoSignup,
  type EstadoSignupCreado,
  RUTA_SIGNUP,
  validarEstadoSignup,
} from "./estado-signup";

/** Código que el navegador recibe (y la página traduce a un mensaje conocido). */
export type CodigoSignup =
  | "conectado"
  | "origen"
  | "sesion"
  | "config"
  | "peticion"
  | "estado"
  | "solo_owner"
  | "numero"
  | "numero_en_uso"
  | "error";

const ESTADOS: Record<CodigoSignup, number> = {
  conectado: 200,
  origen: 403,
  sesion: 401,
  config: 500,
  peticion: 400,
  estado: 400,
  solo_owner: 403,
  numero: 400,
  numero_en_uso: 409,
  error: 502,
};

export type ResultadoInicioSignup =
  | ({ ok: true } & EstadoSignupCreado)
  | { ok: false; codigo: "solo_owner" };

/** Arma el `state` del flujo ligado al usuario y al negocio activo. Solo owners. */
export function iniciarSignup(i: {
  usuarioId: string;
  negocioId: string;
  rol: string;
  clave: Uint8Array;
  ahora: Date;
}): ResultadoInicioSignup {
  if (i.rol !== "owner") return { ok: false, codigo: "solo_owner" };
  return {
    ok: true,
    ...crearEstadoSignup({
      usuarioId: i.usuarioId,
      negocioId: i.negocioId,
      ahora: i.ahora,
      clave: i.clave,
    }),
  };
}

export interface DepsSignup {
  /** Orígenes permitidos (ver `origenesPermitidos`). */
  origenes: readonly string[];
  /** Usuario verificado + negocio activo de la petición, o `null`. */
  contexto(): Promise<ContextoAsistente | null>;
  proveedor: ProveedorWhatsApp;
  /** Lanza si no hay clave (producción sin `WHATSAPP_TOKENS_KEY`): se falla cerrado. */
  clave(): Uint8Array;
  usados: RegistroUsados;
  ahora(): Date;
  guardar(ctx: { usuarioId: string; negocioId: string }, cuenta: WaCuentaNueva): Promise<void>;
}

const Id = z.string().regex(/^[0-9]{1,32}$/);
const Cuerpo = z
  .object({
    state: z.string().min(1).max(256),
    code: z.string().min(1).max(2048),
    wabaId: Id,
    phoneNumberId: Id.optional(),
  })
  .strict();

const MAX_CUERPO_BYTES = 8 * 1024;

function leerCookie(request: Request, nombre: string): string | undefined {
  for (const par of (request.headers.get("cookie") ?? "").split(";")) {
    const i = par.indexOf("=");
    if (i > 0 && par.slice(0, i).trim() === nombre) return par.slice(i + 1).trim();
  }
  return undefined;
}

function responder(codigo: CodigoSignup, limpiarCookie: boolean): Response {
  const headers = new Headers({ "Cache-Control": "no-store" });
  if (limpiarCookie) {
    const secure = process.env.NODE_ENV === "production";
    headers.append(
      "Set-Cookie",
      `${COOKIE_SIGNUP}=; Path=${RUTA_SIGNUP}; Max-Age=0; HttpOnly; SameSite=Lax${secure ? "; Secure" : ""}`,
    );
  }
  return Response.json({ codigo }, { status: ESTADOS[codigo], headers });
}

/**
 * `POST /api/whatsapp/signup`: el navegador devuelve lo que entregó el SDK de Meta (`code`, `waba_id`
 * y `phone_number_id`) junto con el `state` que emitió Turnia. Orden: origen (CSRF) → sesión → clave
 * de cifrado → cuerpo (Zod, con tope) → `state` (cookie, usuario, negocio, vencimiento, un solo uso)
 * → dueño del negocio → canje del código → el número tiene que pertenecer a ese WABA (los ids que
 * manda el navegador no se creen: se verifican con el token recién canjeado) → suscripción de la
 * app → cifrado → upsert en `wa_cuenta`. Responde solo `{ codigo }`: nunca tokens ni detalles de
 * Meta. No se loguea ningún token, código ni state.
 */
export async function manejarSignup(request: Request, deps: DepsSignup): Promise<Response> {
  if (!origenPermitido(request.headers.get("origin"), deps.origenes)) {
    return responder("origen", false);
  }
  const ctx = await deps.contexto();
  if (!ctx) return responder("sesion", false);

  let clave: Uint8Array;
  try {
    clave = deps.clave();
  } catch {
    return responder("config", true);
  }

  const leido = await leerCuerpoLimitado(request, MAX_CUERPO_BYTES);
  if (!leido.ok) return responder("peticion", true);
  let cuerpo: z.infer<typeof Cuerpo>;
  try {
    const parsed = Cuerpo.safeParse(JSON.parse(new TextDecoder().decode(leido.bytes)));
    if (!parsed.success) return responder("peticion", true);
    cuerpo = parsed.data;
  } catch {
    return responder("peticion", true);
  }

  const estado = validarEstadoSignup({
    cookie: leerCookie(request, COOKIE_SIGNUP),
    state: cuerpo.state,
    usuarioId: ctx.usuarioId,
    negocioId: ctx.negocioId,
    ahora: deps.ahora(),
    clave,
    usados: deps.usados,
  });
  if (!estado.ok) return responder("estado", true);

  // Solo el dueño del negocio activo conecta, y se comprueba antes de gastar el código.
  if (ctx.rol !== "owner") return responder("solo_owner", true);

  try {
    const { accessToken } = await deps.proveedor.intercambiarCodigo({ code: cuerpo.code });
    const numeros = await deps.proveedor.obtenerNumeros({ accessToken, wabaId: cuerpo.wabaId });
    const numero =
      cuerpo.phoneNumberId !== undefined
        ? numeros.find((n) => n.id === cuerpo.phoneNumberId)
        : numeros.length === 1
          ? numeros[0]
          : undefined;
    if (!numero) return responder("numero", true);
    await deps.proveedor.suscribirApp({ accessToken, wabaId: cuerpo.wabaId });
    await deps.guardar(
      { usuarioId: ctx.usuarioId, negocioId: ctx.negocioId },
      {
        phoneNumberId: numero.id,
        wabaId: cuerpo.wabaId,
        displayPhone: numero.numeroVisible,
        accessTokenCifrado: cifrarToken(accessToken, clave),
      },
    );
  } catch (error) {
    if (error instanceof WaCuentaError && error.codigo === "numero_en_uso") {
      return responder("numero_en_uso", true);
    }
    if (error instanceof WaCuentaError && error.codigo === "solo_owner") {
      return responder("solo_owner", true);
    }
    // Solo el tipo de fallo: los mensajes de la base o de Meta podrían arrastrar datos.
    console.error(
      "wa-signup: falló la conexión",
      error instanceof ErrorWhatsApp
        ? `proveedor:${error.codigo}`
        : error instanceof WaCuentaError
          ? `cuenta:${error.codigo}`
          : "interno",
    );
    return responder("error", true);
  }
  return responder("conectado", true);
}
