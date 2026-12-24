import { DIAS, NOMBRE_DIA } from "../config/schema.js";
import {
  diaSemana,
  fechaLocalDe,
  inicioDelDia,
  minutosDelDiaLocal,
  sumarDias,
} from "../turnos/tiempo.js";
import type { FechaLocal } from "../turnos/types.js";
import {
  clientesQueDejaronDeVenir,
  type EntradaCapacidad,
  minutosDisponiblesEnRango,
  type PagoPanel,
  type TurnoPanel,
} from "./metricas.js";

/**
 * Métricas del resumen semanal (S3, S7). Mismas convenciones que las del mes (`metricas.ts`) sobre una ventana de 7 días locales:
 * - ingresos = turnos `completado` a precio completo + señas aprobadas (no reembolsadas) de `ausente` y `cancelado`;
 * - un turno «ocupa agenda» si está `reservado`, `completado` o `ausente`;
 * - la forma del resultado calza con `MetricasResumen` de `@turnia/ai` (este paquete no importa ese).
 */

const MIN_MS = 60_000;

export interface PeriodoSemanal {
  /** Primer día (inclusive), fecha local. */
  desde: FechaLocal;
  /** Último día (inclusive). */
  hasta: FechaLocal;
  anteriorDesde: FechaLocal;
  anteriorHasta: FechaLocal;
}

/** Los 7 días locales anteriores a hoy (hoy no cuenta: todavía no terminó) y los 7 de antes, para comparar. */
export function periodoSemanal(ahora: Date | number, zonaHoraria: string): PeriodoSemanal {
  const hoy = fechaLocalDe(ahora instanceof Date ? ahora.getTime() : ahora, zonaHoraria);
  const hasta = sumarDias(hoy, -1);
  return {
    desde: sumarDias(hoy, -7),
    hasta,
    anteriorDesde: sumarDias(hoy, -14),
    anteriorHasta: sumarDias(hoy, -8),
  };
}

/** Cuántos días de historia y de futuro hacen falta para el resumen (nuevos vs. recurrentes, clientes que dejaron de venir a los 60 días). */
export const DIAS_ATRAS_RESUMEN = 120;
export const DIAS_ADELANTE_RESUMEN = 61;

/** `[desde, hasta)` (medianoches locales) de los datos a leer para `metricasSemanales`; cabe en el máximo de `leerDatosMetricas`. */
export function rangoDatosSemanales(
  ahora: Date | number,
  zonaHoraria: string,
): { desde: Date; hasta: Date } {
  const hoy = fechaLocalDe(ahora instanceof Date ? ahora.getTime() : ahora, zonaHoraria);
  return {
    desde: new Date(inicioDelDia(sumarDias(hoy, -DIAS_ATRAS_RESUMEN), zonaHoraria)),
    hasta: new Date(inicioDelDia(sumarDias(hoy, DIAS_ADELANTE_RESUMEN), zonaHoraria)),
  };
}

export interface EntradaSemanal extends EntradaCapacidad {
  turnos: readonly TurnoPanel[];
  pagos: readonly PagoPanel[];
  periodo: PeriodoSemanal;
  zonaHoraria: string;
  ahora: Date;
  /** Los turnos sin cliente (cargados a mano) llevan `clienteId: ""`: cuentan en todo menos en los números de clientes. */
  /** Primer turno que ocupa agenda de cada cliente (toda la historia): define nuevos vs. recurrentes. */
  primerTurnoPorCliente: ReadonlyMap<string, Date>;
}

export interface MetricasSemanales {
  ingresos: { periodo: number; anterior: number; variacionPct: number | null };
  turnosPorEstado: {
    completados: number;
    cancelados: number;
    ausentes: number;
    pendientes: number;
  };
  ocupacionPct: number | null;
  ausentismo: { pct: number; cantidad: number; plataPerdida: number };
  masPedidos: {
    dias: { etiqueta: string; turnos: number }[];
    horarios: { etiqueta: string; turnos: number }[];
  };
  clientes: { nuevos: number; recurrentes: number; dejaronDeVenir: number };
}

const OCUPAN = ["reservado", "completado", "ausente"];
const TOP = 3;

export function metricasSemanales(e: EntradaSemanal): MetricasSemanales {
  const zona = e.zonaHoraria;
  const rango = (desde: FechaLocal, hasta: FechaLocal) => ({
    desde: inicioDelDia(desde, zona),
    hasta: inicioDelDia(sumarDias(hasta, 1), zona),
  });
  const actual = rango(e.periodo.desde, e.periodo.hasta);
  const previo = rango(e.periodo.anteriorDesde, e.periodo.anteriorHasta);
  const en = (t: TurnoPanel, r: { desde: number; hasta: number }) =>
    t.inicio.getTime() >= r.desde && t.inicio.getTime() < r.hasta;

  const sena = new Map<string, number>();
  for (const p of e.pagos) {
    if (p.estado === "aprobado") sena.set(p.turnoId, (sena.get(p.turnoId) ?? 0) + p.monto);
  }
  const ingresos = (r: { desde: number; hasta: number }) => {
    let total = 0;
    for (const t of e.turnos) {
      if (!en(t, r)) continue;
      if (t.estado === "completado") total += t.precio;
      else if (t.estado === "ausente" || t.estado === "cancelado") total += sena.get(t.id) ?? 0;
    }
    return total;
  };
  const ingresoActual = ingresos(actual);
  const ingresoPrevio = ingresos(previo);

  const delPeriodo = e.turnos.filter((t) => en(t, actual));
  const porEstado = { completados: 0, cancelados: 0, ausentes: 0, pendientes: 0 };
  let ocupados = 0;
  let plataPerdida = 0;
  const dias = new Map<number, number>();
  const horas = new Map<number, number>();
  const visitantes = new Set<string>();
  for (const t of delPeriodo) {
    if (t.estado === "completado") porEstado.completados++;
    else if (t.estado === "cancelado") porEstado.cancelados++;
    else if (t.estado === "ausente") {
      porEstado.ausentes++;
      plataPerdida += t.precio;
    } else porEstado.pendientes++;
    if (!OCUPAN.includes(t.estado)) continue;
    ocupados += (t.fin.getTime() - t.inicio.getTime()) / MIN_MS;
    const i = t.inicio.getTime();
    const d = (diaSemana(fechaLocalDe(i, zona)) + 6) % 7;
    const h = Math.floor(minutosDelDiaLocal(i, zona) / 60);
    dias.set(d, (dias.get(d) ?? 0) + 1);
    horas.set(h, (horas.get(h) ?? 0) + 1);
    if (t.clienteId !== "") visitantes.add(t.clienteId);
  }
  const disponibles = minutosDisponiblesEnRango({
    ...e,
    desde: e.periodo.desde,
    hasta: e.periodo.hasta,
    zonaHoraria: zona,
  });
  const cerrados = porEstado.completados + porEstado.ausentes;
  const ordenar = (m: Map<number, number>) =>
    [...m.entries()].sort((a, b) => b[1] - a[1] || a[0] - b[0]).slice(0, TOP);
  let nuevos = 0;
  let recurrentes = 0;
  for (const c of visitantes) {
    const primero = e.primerTurnoPorCliente.get(c);
    if (primero && primero.getTime() < actual.desde) recurrentes++;
    else nuevos++;
  }
  return {
    ingresos: {
      periodo: ingresoActual,
      anterior: ingresoPrevio,
      variacionPct:
        ingresoPrevio === 0 ? null : ((ingresoActual - ingresoPrevio) / ingresoPrevio) * 100,
    },
    turnosPorEstado: porEstado,
    ocupacionPct: disponibles > 0 ? Math.min(100, (ocupados / disponibles) * 100) : null,
    ausentismo: {
      pct: cerrados === 0 ? 0 : (porEstado.ausentes / cerrados) * 100,
      cantidad: porEstado.ausentes,
      plataPerdida,
    },
    masPedidos: {
      dias: ordenar(dias).map(([d, turnos]) => ({
        etiqueta: NOMBRE_DIA[DIAS[d] ?? "lun"],
        turnos,
      })),
      horarios: ordenar(horas).map(([h, turnos]) => ({
        etiqueta: `${String(h).padStart(2, "0")}:00`,
        turnos,
      })),
    },
    clientes: {
      nuevos,
      recurrentes,
      dejaronDeVenir: clientesQueDejaronDeVenir({
        turnos: e.turnos.filter((t) => t.clienteId !== ""),
        ahora: e.ahora,
      }).length,
    },
  };
}
