const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Convention for the `external_reference` of the payment link of a seña (S1): the worker creates
 * the link with this function and parses the payment it later queries to Mercado Pago with
 * `parsearReferencia`. Single source of truth: it lets the turno of a payment be found without
 * trusting the webhook body.
 */
export function referenciaExterna(negocioId: string, turnoId: string): string {
  return `${negocioId}:${turnoId}`;
}

/** Inverse of `referenciaExterna`; null for anything that is not `<uuid>:<uuid>`. Ids come back lowercase. */
export function parsearReferencia(
  referencia: string | null | undefined,
): { negocioId: string; turnoId: string } | null {
  const partes = referencia?.split(":") ?? [];
  const [negocioId, turnoId] = partes;
  if (partes.length !== 2 || !negocioId || !turnoId) return null;
  if (!UUID.test(negocioId) || !UUID.test(turnoId)) return null;
  return { negocioId: negocioId.toLowerCase(), turnoId: turnoId.toLowerCase() };
}
