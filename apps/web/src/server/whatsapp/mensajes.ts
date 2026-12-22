export type CodigoWa =
  | "conectado"
  | "desconectado"
  | "cancelado"
  | "origen"
  | "sesion"
  | "config"
  | "peticion"
  | "estado"
  | "solo_owner"
  | "numero"
  | "numero_en_uso"
  | "sdk"
  | "error";

const MENSAJES: Record<CodigoWa, { tipo: "ok" | "error"; texto: string }> = {
  conectado: { tipo: "ok", texto: "WhatsApp quedó conectado." },
  desconectado: {
    tipo: "ok",
    texto:
      "Desconectamos WhatsApp de Turnia: borramos el acceso guardado y el bot deja de contestar. Para revocar también el permiso en Meta, hacelo desde tu cuenta de WhatsApp Business (Configuración del negocio → Integraciones).",
  },
  cancelado: { tipo: "error", texto: "Cancelaste el alta: WhatsApp no se conectó." },
  origen: {
    tipo: "error",
    texto: "No pudimos verificar el origen de la solicitud. Recargá la página.",
  },
  sesion: { tipo: "error", texto: "Tu sesión venció. Volvé a ingresar." },
  config: {
    tipo: "error",
    texto:
      "WhatsApp no está configurado en el servidor (faltan datos de la app de Meta o la clave de cifrado). Avisale a quien administra Turnia.",
  },
  peticion: { tipo: "error", texto: "La respuesta de Meta no es válida. Probá de nuevo." },
  estado: {
    tipo: "error",
    texto: "La conexión venció o no es válida. Volvé a tocar “Conectar WhatsApp”.",
  },
  solo_owner: { tipo: "error", texto: "Solo el dueño puede conectar o desconectar WhatsApp." },
  numero: {
    tipo: "error",
    texto: "No encontramos ese número en tu cuenta de WhatsApp Business. Probá de nuevo.",
  },
  numero_en_uso: {
    tipo: "error",
    texto: "Ese número ya está conectado a otro negocio de Turnia.",
  },
  sdk: {
    tipo: "error",
    texto:
      "No pudimos abrir la ventana de Meta. Revisá que tu navegador no la esté bloqueando y probá de nuevo.",
  },
  error: {
    tipo: "error",
    texto: "No pudimos completar la conexión con WhatsApp. Probá de nuevo en unos minutos.",
  },
};

/** Mensaje para un `?wa=` conocido; cualquier otro valor se ignora (nunca texto de la URL). */
export function mensajeWa(codigo: string | undefined) {
  return codigo !== undefined && Object.hasOwn(MENSAJES, codigo)
    ? MENSAJES[codigo as CodigoWa]
    : null;
}

/** Lo que el staff puede saber de la conexión (nunca tokens ni ids de Meta). */
export function textoConexionWaStaff(
  estado: { conectado: boolean; conectadoAt: Date | null; displayPhone: string | null },
  formatear: (fecha: Date) => string,
): string {
  if (!estado.conectado) {
    return "WhatsApp no está conectado. Pedile al dueño que lo conecte para que el bot atienda.";
  }
  const numero = estado.displayPhone ? ` (${estado.displayPhone})` : "";
  return estado.conectadoAt
    ? `WhatsApp está conectado${numero} desde el ${formatear(estado.conectadoAt)}.`
    : `WhatsApp está conectado${numero}.`;
}
