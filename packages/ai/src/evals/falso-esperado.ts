import { crearProveedorFalso, type ProveedorLLMFalso } from "../falsos.js";
import { NOMBRE_HERRAMIENTA } from "../prompt.js";
import type { CasoEval } from "./tipos.js";

/**
 * Modelo falso para el smoke de CI: contesta lo que el caso espera. En los turnos intermedios
 * acusa recibo; en el último propone la config esperada, pregunta por lo que falta o declina.
 */
export function proveedorEsperado(caso: CasoEval): ProveedorLLMFalso {
  return crearProveedorFalso((solicitud) => {
    // El primer mensaje de usuario son los datos del sistema, no un turno del comerciante.
    const turno = solicitud.mensajes.filter((m) => m.rol === "usuario").length - 1;
    if (turno < caso.turnos.length) return "Dale, anotado. Seguí contándome.";
    const e = caso.esperado;
    if (e.tipo === "propuesta") {
      return {
        texto: "Armé la propuesta; revisala y confirmá si está bien.",
        llamadas: [
          {
            nombre: NOMBRE_HERRAMIENTA,
            args: { propuesta: e.config, resumen: "Propuesta de prueba del smoke" },
          },
        ],
      };
    }
    if (e.motivo === "faltan_datos") {
      return `¿Me pasás ${e.mencionarAlguna?.[0] ?? "un poco más de detalle"}?`;
    }
    return "Eso llega más adelante. Por ahora te ayudo con servicios, horarios, seña y bloqueos.";
  });
}
