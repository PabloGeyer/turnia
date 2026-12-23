/**
 * Entrada del resumen semanal (Fase 6, S5, S7). Los tipos de las métricas reflejan localmente lo que
 * calcula `@turnia/core` (T1); este paquete no depende de ese cálculo, solo de la forma de los datos.
 */

export interface MetricasResumen {
  /** Pesos enteros. `variacionPct` es null si no hay semana anterior con la que comparar (anterior = 0). */
  ingresos: { periodo: number; anterior: number; variacionPct: number | null };
  turnosPorEstado: {
    completados: number;
    cancelados: number;
    ausentes: number;
    pendientes: number;
  };
  /** Porcentaje 0–100; null si no hay agenda abierta en el período. */
  ocupacionPct: number | null;
  /** `cantidad` de turnos a los que no vinieron y la plata que eso representa. */
  ausentismo: { pct: number; cantidad: number; plataPerdida: number };
  masPedidos: {
    dias: { etiqueta: string; turnos: number }[];
    horarios: { etiqueta: string; turnos: number }[];
  };
  clientes: { nuevos: number; recurrentes: number; dejaronDeVenir: number };
}

/** Resumen de la config que importa para recomendar: la seña. */
export interface ConfigResumen {
  sena: {
    activa: boolean /** Monto fijo en pesos. */;
    monto?: number /** Porcentaje del precio. */;
    porcentaje?: number;
  };
}

export interface EntradaResumen {
  negocio: { nombre: string };
  /** Fechas locales AAAA-MM-DD, ambas inclusive. */
  periodo: { desde: string; hasta: string };
  metricas: MetricasResumen;
  config: ConfigResumen;
}

export type MotivoPlantilla =
  | "sin_modelo"
  | "modo_falso"
  | "error_modelo"
  | "numeros_inventados"
  | "enlace"
  | "largo"
  | "vacio"
  | "sin_recomendacion";

export interface ResultadoResumen {
  /** Mensaje de WhatsApp para el dueño, ya verificado. */
  texto: string;
  /** "ia": lo escribió el modelo y pasó todas las verificaciones; "plantilla": lo armó el código. */
  origen: "ia" | "plantilla";
  /** Cuántas veces se le pidió al modelo que reescribiera (0 o 1). */
  reescrituras: 0 | 1;
  /** Por qué se usó la plantilla. */
  motivo?: MotivoPlantilla;
}
