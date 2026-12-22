/**
 * Ventana de atención al cliente de WhatsApp (S1): dentro de las 24 h posteriores al último
 * mensaje ENTRANTE del cliente se puede mandar texto libre; fuera solo plantillas aprobadas.
 * Funciones puras: el llamador pasa `ahora`.
 */

export const VENTANA_SERVICIO_MS = 24 * 60 * 60 * 1000;
/** Tolerancia a desfase de reloj entre Meta y nuestro servidor (timestamps en segundos). */
export const DESFASE_RELOJ_MS = 5 * 60 * 1000;

export type TipoDeEnvio = "texto_libre" | "plantilla";
type Instante = number | Date;

export interface EntradaVentana {
  /** Último mensaje que escribió el cliente; ausente = nunca escribió. */
  ultimoMensajeClienteEn: Instante | null | undefined;
  ahora: Instante;
}

function ms(v: Instante | null | undefined): number {
  if (v === null || v === undefined) return Number.NaN;
  return v instanceof Date ? v.getTime() : v;
}

/** `true` si pasaron menos de 24 h desde el último mensaje del cliente; exactamente 24 h = cerrada. */
export function ventanaAbierta({ ultimoMensajeClienteEn, ahora }: EntradaVentana): boolean {
  const ultimo = ms(ultimoMensajeClienteEn);
  const now = ms(ahora);
  if (!Number.isFinite(ultimo) || !Number.isFinite(now)) return false;
  const transcurrido = now - ultimo;
  return transcurrido >= -DESFASE_RELOJ_MS && transcurrido < VENTANA_SERVICIO_MS;
}

export function tipoDeEnvio(entrada: EntradaVentana): TipoDeEnvio {
  return ventanaAbierta(entrada) ? "texto_libre" : "plantilla";
}
