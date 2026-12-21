import {
  ErrorPagos,
  type EstadoPago,
  type Pago,
  type ProveedorPagos,
  type TokensMp,
} from "./tipos.js";

export interface PagarOpciones {
  estado?: Extract<EstadoPago, "aprobado" | "rechazado" | "pendiente">;
  paymentId?: string;
  /** Para simular un pago tardío (aprobado después de `venceAt`). */
  fechaAprobacion?: Date;
}

export interface ProveedorPagosFalso extends ProveedorPagos {
  modo: "falso";
  /** Simula que el cliente pagó el link; devuelve el id del pago. */
  simularPago(preferenciaId: string, opciones?: PagarOpciones): string;
  /** Hace que los reembolsos fallen (o vuelvan a funcionar). */
  fallarReembolsos(falla: boolean): void;
  readonly reembolsos: ReadonlyArray<{ paymentId: string; idempotencyKey: string }>;
  readonly links: ReadonlyArray<{
    preferenciaId: string;
    externalReference: string;
    venceAt: Date;
  }>;
}

/** Proveedor en memoria, sin red. Resuelve links, pagos guionados y reembolsos a pedido. */
export function crearProveedorPagosFalso(): ProveedorPagosFalso {
  let seq = 0;
  const preferencias = new Map<
    string,
    { externalReference: string; monto: number; venceAt: Date }
  >();
  const pagos = new Map<string, Pago>();
  const reembolsados = new Set<string>();
  const reembolsosPorClave = new Map<string, string>();
  const reembolsos: { paymentId: string; idempotencyKey: string }[] = [];
  const linksCreados: { preferenciaId: string; externalReference: string; venceAt: Date }[] = [];
  const linksPorClave = new Map<string, { preferenciaId: string; url: string }>();
  let reembolsoFalla = false;

  const tokens = (): TokensMp => ({
    accessToken: `falso-access-${++seq}`,
    refreshToken: `falso-refresh-${seq}`,
    expiraEn: 15_552_000,
    mpUserId: "falso-user",
    scope: "offline_access read write",
  });

  return {
    nombre: "mercadopago-falso",
    modo: "falso",
    urlAutorizacion({ redirectUri, state }) {
      const u = new URL("https://falso.turnia.invalid/mp/autorizar");
      u.searchParams.set("state", state);
      u.searchParams.set("redirect_uri", redirectUri);
      return u.toString();
    },
    async intercambiarCodigo({ code }) {
      if (code === "invalido")
        throw new ErrorPagos("rechazado", "Código de autorización inválido (modo de prueba)");
      return tokens();
    },
    async refrescarToken({ refreshToken }) {
      if (!refreshToken.startsWith("falso-refresh-")) {
        throw new ErrorPagos("token_invalido", "Refresh token inválido (modo de prueba)");
      }
      return tokens();
    },
    async crearLinkDePago(i) {
      const previo = linksPorClave.get(i.idempotencyKey);
      if (previo) return previo;
      const preferenciaId = `falso-pref-${++seq}`;
      preferencias.set(preferenciaId, {
        externalReference: i.externalReference,
        monto: i.monto,
        venceAt: i.venceAt,
      });
      linksCreados.push({
        preferenciaId,
        externalReference: i.externalReference,
        venceAt: i.venceAt,
      });
      const link = { preferenciaId, url: `https://falso.turnia.invalid/pagar/${preferenciaId}` };
      linksPorClave.set(i.idempotencyKey, link);
      return link;
    },
    async consultarPago({ paymentId }) {
      const p = pagos.get(paymentId);
      if (!p) throw new ErrorPagos("no_encontrado", "Pago inexistente (modo de prueba)", 404);
      return { ...p };
    },
    async reembolsar({ paymentId, idempotencyKey }) {
      const previo = reembolsosPorClave.get(idempotencyKey);
      if (previo) return { reembolsoId: previo, estado: "aprobado" };
      const p = pagos.get(paymentId);
      if (!p) throw new ErrorPagos("no_encontrado", "Pago inexistente (modo de prueba)", 404);
      if (reembolsoFalla)
        throw new ErrorPagos("rechazado", "Reembolso rechazado (modo de prueba)", 400);
      if (p.estado !== "aprobado" || reembolsados.has(paymentId)) {
        throw new ErrorPagos("rechazado", "El pago no se puede reembolsar (modo de prueba)", 400);
      }
      reembolsados.add(paymentId);
      pagos.set(paymentId, { ...p, estado: "reembolsado" });
      const reembolsoId = `falso-refund-${++seq}`;
      reembolsosPorClave.set(idempotencyKey, reembolsoId);
      reembolsos.push({ paymentId, idempotencyKey });
      return { reembolsoId, estado: "aprobado" };
    },
    simularPago(preferenciaId, o = {}) {
      const pref = preferencias.get(preferenciaId);
      if (!pref) throw new Error(`Preferencia desconocida: ${preferenciaId}`);
      const estado = o.estado ?? "aprobado";
      const id = o.paymentId ?? `falso-pago-${++seq}`;
      pagos.set(id, {
        id,
        estado,
        monto: pref.monto,
        externalReference: pref.externalReference,
        fechaAprobacion: estado === "aprobado" ? (o.fechaAprobacion ?? new Date()) : null,
      });
      return id;
    },
    fallarReembolsos(falla) {
      reembolsoFalla = falla;
    },
    reembolsos,
    links: linksCreados,
  };
}
