import {
  listarReembolsosPendientes,
  PagoError,
  registrarReembolso,
  reintentarReembolsosFallidos,
} from "@turnia/db";
import { ErrorPagos } from "@turnia/pagos";
import { clasificar } from "./errores.js";
import { avisarProblemaMp, type DepsPagos, obtenerAccessToken } from "./tokens.js";

export const JOB_REEMBOLSOS = "reembolsos";
export const JOB_REINTENTAR_REEMBOLSOS = "reintentar-reembolsos";
const LOTE_POR_DEFECTO = 50;

/**
 * `X-Idempotency-Key` of a refund request: the pago plus the number of the attempt as MP sees it
 * (`reembolso_rechazos` — the definite rejections already recorded — + 1). The key rotates ONLY after
 * MP definitively rejected the refund: MP keeps the answer stored under a key, so retrying a rejected
 * refund with the same key would just replay the rejection. After a transient failure (network, rate
 * limit, timeout) the request may have reached MP, so the retry repeats the same key and MP cannot
 * refund twice; so do a crash between MP's answer and our record, or two runs at once.
 * 64 characters at most, `[A-Za-z0-9_-]`.
 */
export function claveReembolso(pago: { id: string; reembolsoRechazos: number }): string {
  return `turnia-reembolso-${pago.id}-a${pago.reembolsoRechazos + 1}`;
}

/**
 * Asks Mercado Pago to refund every pago in `reembolso_pendiente` (S7, S8) and records the outcome.
 * The idempotency key (`claveReembolso`) is stable within an attempt and changes with each retry.
 * A failure is recorded as `reembolso_fallido` (one attempt, short code); `ejecutarReintentos` brings
 * it back up to 5 times. One pago failing never stops the others.
 */
export async function ejecutarReembolsos(
  deps: DepsPagos & { lote?: number },
): Promise<{ reembolsados: number; fallidos: number }> {
  const pendientes = await listarReembolsosPendientes(deps.db, {
    limite: deps.lote ?? LOTE_POR_DEFECTO,
  });
  let reembolsados = 0;
  let fallidos = 0;
  for (const pago of pendientes) {
    try {
      if (!pago.mpPaymentId) {
        await registrarReembolso(deps.db, {
          pagoId: pago.id,
          resultado: { estado: "reembolso_fallido", error: "sin_pago_mp" },
          ahora: deps.ahora(),
        });
        fallidos++;
        continue;
      }
      let resultado: Parameters<typeof registrarReembolso>[1]["resultado"];
      try {
        const accessToken = await obtenerAccessToken(deps, pago.negocioId);
        const r = await deps.proveedor.reembolsar({
          accessToken,
          paymentId: pago.mpPaymentId,
          idempotencyKey: claveReembolso(pago),
        });
        resultado =
          r.estado === "rechazado"
            ? { estado: "reembolso_fallido", error: "mp_rechazado", definitivo: true }
            : { estado: "reembolsado", reembolsoId: r.reembolsoId };
      } catch (error) {
        const { codigo } = clasificar(error);
        resultado = {
          estado: "reembolso_fallido",
          error: codigo,
          // Only MP's explicit rejection is definite; anything else may be retried with the same key.
          definitivo: error instanceof ErrorPagos && error.codigo === "rechazado",
        };
      }
      const registrado = await registrarReembolso(deps.db, {
        pagoId: pago.id,
        resultado,
        ahora: deps.ahora(),
      });
      if (resultado.estado === "reembolsado") {
        reembolsados++;
        deps.log("pago.reembolsado", { pagoId: pago.id });
      } else {
        fallidos++;
        deps.log("pago.reembolso_fallido", {
          pagoId: pago.id,
          codigo: resultado.error,
          intentos: registrado.pago.reembolsoIntentos,
        });
      }
    } catch (error) {
      // The outcome could not be recorded (database, a concurrent run already did): the pago keeps
      // its state and the next pass looks at it again.
      deps.log("pago.reembolso_error", {
        pagoId: pago.id,
        codigo: error instanceof PagoError ? error.codigo : "error_interno",
      });
    }
  }
  return { reembolsados, fallidos };
}

/** Pagos already reported as exhausted by this process (the alert fires once, not every minute). */
const agotadosAlertados = new Set<string>();

/**
 * Puts failed refunds with attempts left back in the queue of `ejecutarReembolsos` and reports the
 * exhausted ones (5 attempts) as an alert event: ids and counters only, never client data.
 */
export async function ejecutarReintentos(
  deps: DepsPagos & { lote?: number },
): Promise<{ reintentados: number; agotados: number }> {
  const r = await reintentarReembolsosFallidos(deps.db, {
    ahora: deps.ahora(),
    limite: deps.lote ?? LOTE_POR_DEFECTO,
  });
  for (const pago of r.agotados) {
    if (agotadosAlertados.has(pago.id)) continue;
    agotadosAlertados.add(pago.id);
    // S7: el dueño se entera (un aviso por pago; la clave de `notificacion_enviada` lo asegura entre procesos y reinicios).
    avisarProblemaMp(deps, {
      negocioId: pago.negocioId,
      motivo: "reembolso_agotado",
      referencia: pago.id,
    });
    deps.log("pago.reembolso_agotado", {
      pagoId: pago.id,
      negocioId: pago.negocioId,
      intentos: pago.reembolsoIntentos,
    });
  }
  return { reintentados: r.reintentados.length, agotados: r.agotados.length };
}
