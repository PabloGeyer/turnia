export type CodigoMp =
  | "conectado"
  | "desconectado"
  | "cancelado"
  | "estado"
  | "solo_owner"
  | "config"
  | "error";

const MENSAJES: Record<CodigoMp, { tipo: "ok" | "error"; texto: string }> = {
  conectado: { tipo: "ok", texto: "Mercado Pago quedó conectado." },
  desconectado: {
    tipo: "ok",
    texto:
      "Desconectamos Mercado Pago de Turnia. Para revocar el acceso también en Mercado Pago, hacelo desde tu cuenta (Seguridad → Aplicaciones conectadas).",
  },
  cancelado: { tipo: "error", texto: "Cancelaste la autorización: Mercado Pago no se conectó." },
  estado: {
    tipo: "error",
    texto: "La conexión venció o no es válida. Volvé a tocar “Conectar Mercado Pago”.",
  },
  solo_owner: { tipo: "error", texto: "Solo el dueño puede conectar Mercado Pago." },
  config: {
    tipo: "error",
    texto: "Los pagos no están configurados en el servidor. Avisale a quien administra Turnia.",
  },
  error: {
    tipo: "error",
    texto: "No pudimos completar la conexión con Mercado Pago. Probá de nuevo en unos minutos.",
  },
};

/** Mensaje para un `?mp=` conocido; cualquier otro valor se ignora (nunca texto de la URL). */
export function mensajeMp(codigo: string | undefined) {
  return codigo !== undefined && Object.hasOwn(MENSAJES, codigo)
    ? MENSAJES[codigo as CodigoMp]
    : null;
}

/** Error que MP devuelve en la redirección → código propio (el texto crudo nunca se muestra). */
export function codigoErrorProveedor(error: string): CodigoMp {
  return error === "access_denied" ? "cancelado" : "error";
}

const ETIQUETAS: Record<string, string> = {
  pendiente: "Pendiente de seña",
  aprobado: "Seña pagada",
  rechazado: "Pago rechazado",
  reembolso_pendiente: "Reembolso pendiente",
  reembolsado: "Reembolsado",
  reembolso_fallido: "Reembolso fallido (revisar)",
};

export function etiquetaEstadoPago(estado: string): string {
  return Object.hasOwn(ETIQUETAS, estado) ? (ETIQUETAS[estado] as string) : "Estado desconocido";
}

/** Solo los últimos 4 caracteres del id de la cuenta de MP. */
export function mascararMpUserId(id: string): string {
  return id.length <= 4 ? "••••" : `••••${id.slice(-4)}`;
}

/**
 * Qué mostrar del link de pago de una seña: el texto del enlace cuando existe, el motivo cuando no
 * se pudo crear (`mp_no_conectado` → "Mercado Pago no conectado": el turno vence solo, S6), o ""
 * si el pago ya no espera la seña.
 */
export function etiquetaLinkPago(p: {
  estado: string;
  link: string | null;
  linkError: string | null;
}): string {
  if (p.estado !== "pendiente") return "";
  if (p.link) return "Link de pago";
  if (p.linkError === "mp_no_conectado") return "Mercado Pago no conectado";
  if (p.linkError) return "No pudimos crear el link de pago";
  return "Creando el link de pago…";
}

/**
 * Lo que el staff puede saber de la conexión con Mercado Pago (viene de `estadoConexionMp`: nunca
 * tokens ni el id de la cuenta). `formatear` pone la fecha en el formato local del panel.
 */
export function textoConexionStaff(
  estado: { conectado: boolean; conectadoAt: Date | null },
  formatear: (fecha: Date) => string,
): string {
  if (!estado.conectado) {
    return "Mercado Pago no está conectado. Pedile al dueño que lo conecte para cobrar señas.";
  }
  return estado.conectadoAt
    ? `Mercado Pago está conectado desde el ${formatear(estado.conectadoAt)}.`
    : "Mercado Pago está conectado.";
}
