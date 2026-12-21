export interface ErrorConfigLike {
  codigo?: string | undefined;
  mensajes?: readonly string[] | undefined;
}

export interface MensajeError {
  mensaje: string;
  detalles: string[];
}

const GENERICO = "No pudimos aplicar los cambios. Probá de nuevo en un rato.";

/**
 * Traduce un `ConfigError.codigo` a un mensaje para el comerciante. Cualquier código desconocido
 * (o `error_base`) da el genérico: nunca se muestra texto crudo de la base.
 */
export function mensajeErrorConfig(error: ErrorConfigLike): MensajeError {
  switch (error.codigo) {
    case "version_desactualizada":
      return {
        mensaje:
          "La configuración cambió mientras charlabas; pedile al asistente que vuelva a proponer",
        detalles: [],
      };
    case "propuesta_invalida":
      return {
        mensaje: "La propuesta no es válida. Pedile al asistente que la corrija:",
        detalles: [...(error.mensajes ?? [])],
      };
    case "solo_owner":
      return {
        mensaje: "Solo el dueño del negocio puede aplicar cambios en la configuración.",
        detalles: [],
      };
    case "sin_acceso":
      return { mensaje: "No tenés acceso a la configuración de este negocio.", detalles: [] };
    default:
      return { mensaje: GENERICO, detalles: [] };
  }
}
