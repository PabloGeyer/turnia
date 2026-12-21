import type { ProveedorPagos } from "@turnia/pagos";
import { crearEstadoOauth } from "./estado-oauth";

export type ResultadoConexion =
  | { ok: true; url: string; state: string; cookie: string; expiraAt: Date }
  | { ok: false; codigo: "solo_owner" };

/** `${BETTER_AUTH_URL}/api/pagos/mp/callback`, o `MP_REDIRECT_URI` si está. */
export function redirectUriDesdeEnv(env: Record<string, string | undefined>): string {
  const explicita = env.MP_REDIRECT_URI?.trim();
  if (explicita) return explicita;
  const base = (env.BETTER_AUTH_URL?.trim() || "http://localhost:3000").replace(/\/+$/, "");
  return `${base}/api/pagos/mp/callback`;
}

/**
 * Arma el inicio del OAuth: state + PKCE ligados al usuario y al negocio activo. Solo owners.
 * Con el proveedor falso no hay a dónde ir: se vuelve directo al callback con un código de
 * prueba (la página muestra el banner de modo de prueba; no se simula una pantalla de MP).
 */
export function prepararConexion(i: {
  usuarioId: string;
  negocioId: string;
  rol: string;
  proveedor: ProveedorPagos;
  clientId: string;
  redirectUri: string;
  clave: Uint8Array;
  ahora: Date;
}): ResultadoConexion {
  if (i.rol !== "owner") return { ok: false, codigo: "solo_owner" };
  const e = crearEstadoOauth({
    usuarioId: i.usuarioId,
    negocioId: i.negocioId,
    ahora: i.ahora,
    clave: i.clave,
  });
  let url: string;
  if (i.proveedor.modo === "falso") {
    const u = new URL(i.redirectUri);
    u.searchParams.set("code", "falso-code");
    u.searchParams.set("state", e.state);
    url = u.toString();
  } else {
    url = i.proveedor.urlAutorizacion({
      clientId: i.clientId,
      redirectUri: i.redirectUri,
      state: e.state,
      codeChallenge: e.codeChallenge,
    });
  }
  return { ok: true, url, state: e.state, cookie: e.cookie, expiraAt: e.expiraAt };
}
