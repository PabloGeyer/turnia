import { cifrarToken } from "@turnia/core";
import { ErrorPagos, type ProveedorPagos } from "@turnia/pagos";
import { z } from "zod";
import type { ContextoAsistente } from "../asistente/contexto";
import type { CuentaNueva } from "./cuenta";
import {
  COOKIE_ESTADO_OAUTH,
  type RegistroUsados,
  RUTA_CALLBACK,
  validarEstadoOauth,
} from "./estado-oauth";
import { type CodigoMp, codigoErrorProveedor } from "./mensajes";

export interface DepsCallback {
  /** Usuario verificado + negocio activo de la petición, o `null`. */
  contexto(): Promise<ContextoAsistente | null>;
  proveedor: ProveedorPagos;
  redirectUri: string;
  /** Lanza si no hay clave (producción sin `PAGOS_TOKENS_KEY`): se falla cerrado. */
  clave(): Uint8Array;
  usados: RegistroUsados;
  ahora(): Date;
  guardar(ctx: { usuarioId: string; negocioId: string }, cuenta: CuentaNueva): Promise<void>;
}

const Params = z.object({
  state: z.string().min(1).max(256),
  code: z.string().min(1).max(2048).optional(),
  error: z.string().max(256).optional(),
});

function leerCookie(request: Request, nombre: string): string | undefined {
  for (const par of (request.headers.get("cookie") ?? "").split(";")) {
    const i = par.indexOf("=");
    if (i > 0 && par.slice(0, i).trim() === nombre) return par.slice(i + 1).trim();
  }
  return undefined;
}

function redirigir(destino: string, secure: boolean): Response {
  const limpiar = `${COOKIE_ESTADO_OAUTH}=; Path=${RUTA_CALLBACK}; Max-Age=0; HttpOnly; SameSite=Lax${secure ? "; Secure" : ""}`;
  return new Response(null, {
    status: 303,
    headers: { Location: destino, "Set-Cookie": limpiar, "Cache-Control": "no-store" },
  });
}

/**
 * `GET /api/pagos/mp/callback`. Orden: sesión → clave de cifrado → parámetros → `state` (cookie,
 * usuario, negocio, vencimiento, un solo uso) → dueño del negocio → `error` de MP → intercambio del
 * código con PKCE → cifrado → upsert. Siempre responde con un redirect a `/panel/pagos?mp=<código>`
 * (nunca texto crudo) y borra la cookie del flujo. No se loguea ningún token, código ni state.
 * La protección CSRF de este GET es el `state` ligado a la cookie del navegador (no hay `Origin`
 * en una redirección de primer nivel).
 */
export async function manejarCallback(request: Request, deps: DepsCallback): Promise<Response> {
  const secure = process.env.NODE_ENV === "production";
  const ir = (codigo: CodigoMp) => redirigir(`/panel/pagos?mp=${codigo}`, secure);

  const ctx = await deps.contexto();
  if (!ctx) return redirigir("/ingresar", secure);

  let clave: Uint8Array;
  try {
    clave = deps.clave();
  } catch {
    return ir("config");
  }

  const url = new URL(request.url);
  const params = Params.safeParse({
    state: url.searchParams.get("state") ?? undefined,
    code: url.searchParams.get("code") ?? undefined,
    error: url.searchParams.get("error") ?? undefined,
  });
  if (!params.success) return ir("estado");

  const estado = validarEstadoOauth({
    cookie: leerCookie(request, COOKIE_ESTADO_OAUTH),
    state: params.data.state,
    usuarioId: ctx.usuarioId,
    negocioId: ctx.negocioId,
    ahora: deps.ahora(),
    clave,
    usados: deps.usados,
  });
  if (!estado.ok) return ir("estado");

  // Solo el dueño del negocio activo conecta, y se comprueba antes de gastar el código.
  if (ctx.rol !== "owner") return ir("solo_owner");

  if (params.data.error !== undefined) return ir(codigoErrorProveedor(params.data.error));
  if (params.data.code === undefined) return ir("error");

  try {
    const t = await deps.proveedor.intercambiarCodigo({
      code: params.data.code,
      redirectUri: deps.redirectUri,
      codeVerifier: estado.codeVerifier,
    });
    await deps.guardar(
      { usuarioId: ctx.usuarioId, negocioId: ctx.negocioId },
      {
        mpUserId: t.mpUserId,
        accessTokenCifrado: cifrarToken(t.accessToken, clave),
        refreshTokenCifrado: cifrarToken(t.refreshToken, clave),
        expiraAt: new Date(deps.ahora().getTime() + t.expiraEn * 1000),
        scope: t.scope,
      },
    );
  } catch (error) {
    // Solo el tipo de fallo: los mensajes de la base o del proveedor podrían arrastrar datos.
    console.error(
      "mp-callback: falló la conexión",
      error instanceof ErrorPagos ? `proveedor:${error.codigo}` : "interno",
    );
    return ir("error");
  }
  return ir("conectado");
}
