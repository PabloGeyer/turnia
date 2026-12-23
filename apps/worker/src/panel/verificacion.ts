import { type PayloadVerificacionCelular, ventanaAbierta } from "@turnia/core";
import {
  AlertasError,
  generarVerificacionCelular,
  leerAlertasDelNegocio,
  ultimoMensajeDeTelefono,
  VERIFICACION_TTL_MS,
} from "@turnia/db";
import type { DepsWhatsapp } from "../whatsapp/deps.js";
import { enviarAlDuenoUnaVez } from "./dueno.js";

export type ResultadoVerificacion =
  /** El código salió. */
  | "enviado"
  /** El pedido ya no rige (otro más nuevo, cambió el celular, ya está verificado o pasaron 10 min). */
  | "no_vigente"
  /** Un reintento del job: el código ya se generó (no se genera otro; el dueño pide uno nuevo si no le llegó). */
  | "ya_generado"
  /** Sin plantilla aprobada y fuera de la ventana: no se genera nada (el pedido sigue vigente). */
  | "sin_plantilla"
  /** Se generó y reclamó, pero WhatsApp no lo aceptó (el dueño pide otro código). */
  | "fallido"
  | "omitido";

/** Texto del código; fuera de ventana va como parámetro de la plantilla. Nunca se loguea. */
const textoCodigo = (codigo: string) =>
  `Tu código de verificación de Turnia es ${codigo}. Vence en ${VERIFICACION_TTL_MS / 60_000} minutos. Si no lo pediste, ignorá este mensaje.`;

/**
 * `enviar-codigo-verificacion-celular` (S6; contrato con `apps/web` en `@turnia/core`): genera el código de 6 dígitos con un CSPRNG,
 * guarda SOLO su HMAC-SHA256 (`ALERTAS_CODIGO_SECRET`, que la base no ve), reclama `verificacion` con el id del pedido y lo manda al
 * celular cargado desde el WhatsApp del negocio (el código no se guarda ni se loguea en ningún lado). Un solo código por pedido: el
 * reintento de un job no genera otro. Sin secreto en producción falla cerrado (`secreto_faltante`, sin tocar la base).
 */
export async function enviarCodigoVerificacion(
  deps: DepsWhatsapp,
  payload: PayloadVerificacionCelular,
): Promise<ResultadoVerificacion> {
  const opciones = deps.secretoCodigo ? { secreto: deps.secretoCodigo } : undefined;
  const alertas = await leerAlertasDelNegocio(deps.db, payload.negocioId);
  if (!alertas || alertas.celular === null || alertas.celularVerificado) return "no_vigente";
  // Sin forma de mandarlo (fuera de ventana y sin plantilla) no se gasta el pedido generando un código que nadie va a recibir.
  const ultimo = await ultimoMensajeDeTelefono(deps.db, {
    negocioId: payload.negocioId,
    telefono: alertas.celular,
  });
  if (
    !ventanaAbierta({ ultimoMensajeClienteEn: ultimo, ahora: deps.ahora() }) &&
    !deps.plantillas.verificacion
  ) {
    deps.log("panel.sin_plantilla", { tipo: "verificacion" });
    return "sin_plantilla";
  }
  const g = await generarVerificacionCelular(deps.db, payload, opciones);
  if (g.resultado !== "ok") return g.resultado;
  const r = await enviarAlDuenoUnaVez(deps, {
    negocioId: payload.negocioId,
    tipo: "verificacion",
    clave: g.claveEnvio,
    celular: g.celular,
    texto: textoCodigo(g.codigo),
    plantilla: { nombre: deps.plantillas.verificacion, parametros: [g.codigo] },
  });
  if (r.estado === "enviado") return "enviado";
  if (r.estado === "fallido") return "fallido";
  return "omitido";
}

/** Los errores del contrato con su código corto (nunca el mensaje en español): lo que ve `failedReason`. */
export function codigoDeAlertasError(error: unknown): string | undefined {
  return error instanceof AlertasError ? error.codigo : undefined;
}
