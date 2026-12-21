import { PagoError } from "@turnia/db";
import { ErrorPagos } from "@turnia/pagos";

/** A failure retrying cannot fix. `codigo` is short, stable and safe to store and log. */
export class FalloPermanente extends Error {
  constructor(readonly codigo: string) {
    super(codigo);
    this.name = "FalloPermanente";
  }
}

export interface Clasificacion {
  permanente: boolean;
  /** Short code: never carries provider text, SQL, tokens or client data. */
  codigo: string;
}

/**
 * Transient (retry with backoff): network, rate limit, a payment MP does not show yet (404) and
 * database hiccups (`error_base` or anything unexpected). Permanent: everything else MP or the
 * database reports about the request itself (invalid token, rejected, malformed answer, a payment
 * that belongs to another turno...).
 */
export function clasificar(error: unknown): Clasificacion {
  if (error instanceof FalloPermanente) return { permanente: true, codigo: error.codigo };
  if (error instanceof ErrorPagos) {
    const transitorio =
      error.codigo === "red" || error.codigo === "rate_limit" || error.codigo === "no_encontrado";
    return { permanente: !transitorio, codigo: `mp_${error.codigo}` };
  }
  if (error instanceof PagoError) {
    return { permanente: error.codigo !== "error_base", codigo: `db_${error.codigo}` };
  }
  return { permanente: false, codigo: "error_interno" };
}
