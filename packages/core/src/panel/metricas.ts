import type { DiaClave } from "../config/schema.js";
import { DIAS } from "../config/schema.js";
import type { TurnoEstado } from "../pagos/estados.js";
import { minutosDeHora } from "../turnos/disponibilidad.js";
import {
  diaSemana,
  fechaLocalDe,
  inicioDelDia,
  localAInstante,
  minutosDelDiaLocal,
  parsearFecha,
  sumarDias,
  validarZonaHoraria,
} from "../turnos/tiempo.js";
import type { Bloqueo, FechaLocal, Franja, Profesional } from "../turnos/types.js";

/**
 * Métricas del panel (S2): funciones puras sobre datos ya leídos (bajo RLS). Sin I/O, sin reloj
 * (`ahora` se inyecta). Todos los límites son hora local del negocio, seguros con DST.
 *
 * Convenciones:
 * - Un turno pertenece a un mes por la fecha LOCAL de su `inicio` (mes = [00:00 del 1, 00:00 del
 *   1 siguiente), semiabierto).
 * - «Turno que ocupa agenda» = `reservado`, `completado` o `ausente` (no `pendiente_sena` ni
 *   `cancelado`). Es también lo que cuenta como «pidió ese día/horario» y como visita de cliente.
 * - Montos en pesos enteros.
 */

export class PanelError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PanelError";
  }
}

const MIN_MS = 60_000;
const DIA_MS = 86_400_000;

export interface TurnoPanel {
  id: string;
  estado: TurnoEstado;
  inicio: Date;
  /** Fin del turno (si incluye margen, la ocupación lo incluye también). */
  fin: Date;
  /** Precio del servicio en pesos. */
  precio: number;
  clienteId: string;
  profesionalId: string;
}

export interface PagoPanel {
  turnoId: string;
  monto: number;
  /** Solo `aprobado` cuenta; `reembolsado` (devuelto al cliente) y el resto valen 0. */
  estado:
    | "aprobado"
    | "reembolsado"
    | "pendiente"
    | "rechazado"
    | "reembolso_pendiente"
    | "reembolso_fallido";
}

const OCUPAN: readonly TurnoEstado[] = ["reservado", "completado", "ausente"];
const ocupaAgenda = (t: TurnoPanel) => OCUPAN.includes(t.estado);

// ── Períodos ────────────────────────────────────────────────────────────────

const MES_RE = /^(\d{4})-(0[1-9]|1[0-2])$/;

function parsearMes(mes: string): { anio: number; mes: number } {
  const m = MES_RE.exec(mes);
  if (!m) throw new PanelError(`mes inválido "${mes}" (se espera AAAA-MM, por ejemplo 2026-03)`);
  return { anio: Number(m[1]), mes: Number(m[2]) };
}

function sumarMeses(mes: string, delta: number): string {
  const { anio, mes: m } = parsearMes(mes);
  const idx = anio * 12 + (m - 1) + delta;
  return `${String(Math.floor(idx / 12)).padStart(4, "0")}-${String((idx % 12) + 1).padStart(2, "0")}`;
}

/** Instantes [desde, hasta) del mes `AAAA-MM` en la zona del negocio (medianoche local). */
export function limitesDelMes(mes: string, zonaHoraria: string): { desde: Date; hasta: Date } {
  parsearMes(mes);
  validarZonaHoraria(zonaHoraria);
  return {
    desde: new Date(inicioDelDia(`${mes}-01`, zonaHoraria)),
    hasta: new Date(inicioDelDia(`${sumarMeses(mes, 1)}-01`, zonaHoraria)),
  };
}

function enMes(t: TurnoPanel, mes: string, zona: string): boolean {
  const { desde, hasta } = limitesDelMes(mes, zona);
  const i = t.inicio.getTime();
  return i >= desde.getTime() && i < hasta.getTime();
}

interface EntradaMes {
  turnos: readonly TurnoPanel[];
  /** Mes en formato AAAA-MM (hora local del negocio). */
  mes: string;
  zonaHoraria: string;
}

// ── Ingresos ────────────────────────────────────────────────────────────────

export interface Variacion {
  absoluta: number;
  /** Cambio porcentual contra el mes anterior; `null` si el anterior fue 0 (no hay base). */
  porcentaje: number | null;
}

export interface IngresosDelMes {
  actual: number;
  anterior: number;
  variacion: Variacion;
  /** Parte de `actual` que viene de señas retenidas (ausentes y cancelados sin reembolso). */
  senasRetenidas: number;
}

function ingresosDe(
  turnos: readonly TurnoPanel[],
  pagos: readonly PagoPanel[],
  mes: string,
  zona: string,
): { total: number; senas: number } {
  const senaPorTurno = new Map<string, number>();
  for (const p of pagos) {
    if (p.estado === "aprobado")
      senaPorTurno.set(p.turnoId, (senaPorTurno.get(p.turnoId) ?? 0) + p.monto);
  }
  let total = 0;
  let senas = 0;
  for (const t of turnos) {
    if (!enMes(t, mes, zona)) continue;
    if (t.estado === "completado") total += t.precio;
    else if (t.estado === "ausente" || t.estado === "cancelado") {
      const s = senaPorTurno.get(t.id) ?? 0;
      total += s;
      senas += s;
    }
  }
  return { total, senas };
}

/**
 * Ingresos del mes = plata que el negocio efectivamente se quedó, por mes del turno:
 * - `completado`: su precio completo (la seña ya está incluida en el precio, no se suma dos veces);
 * - `ausente` y `cancelado`: solo la seña aprobada que NO se reembolsó (la retenida);
 * - `reservado` (todavía no pasó o sin marcar) y `pendiente_sena`: 0.
 * Se compara con el mes anterior (calendario, p. ej. enero vs. diciembre del año previo).
 */
export function ingresosDelMes(
  entrada: EntradaMes & { pagos: readonly PagoPanel[] },
): IngresosDelMes {
  const { turnos, pagos, mes, zonaHoraria } = entrada;
  const actual = ingresosDe(turnos, pagos, mes, zonaHoraria);
  const anterior = ingresosDe(turnos, pagos, sumarMeses(mes, -1), zonaHoraria);
  const absoluta = actual.total - anterior.total;
  return {
    actual: actual.total,
    anterior: anterior.total,
    variacion: {
      absoluta,
      porcentaje: anterior.total === 0 ? null : (absoluta / anterior.total) * 100,
    },
    senasRetenidas: actual.senas,
  };
}

// ── Turnos y ocupación ──────────────────────────────────────────────────────

export interface TurnosYOcupacion {
  total: number;
  porEstado: Record<TurnoEstado, number>;
  minutosOcupados: number;
  minutosDisponibles: number;
  /** minutosOcupados / minutosDisponibles, tope 1; `null` si no hay capacidad. */
  ocupacion: number | null;
}

export interface EntradaCapacidad {
  franjas: readonly Franja[];
  /** Sin profesionales se asume uno implícito con las franjas del negocio. */
  profesionales?: readonly Profesional[];
  bloqueos?: readonly Bloqueo[];
  feriados?: readonly FechaLocal[];
  /** Si el negocio abre los feriados. Por defecto no (igual que el motor de turnos). */
  atiendeFeriados?: boolean;
}

interface Intervalo {
  inicio: number;
  fin: number;
}

function restar(base: Intervalo, huecos: Intervalo[]): number {
  const ordenados = huecos
    .map((h) => ({ inicio: Math.max(h.inicio, base.inicio), fin: Math.min(h.fin, base.fin) }))
    .filter((h) => h.fin > h.inicio)
    .sort((a, b) => a.inicio - b.inicio);
  let libre = base.fin - base.inicio;
  let hasta = base.inicio;
  for (const h of ordenados) {
    const inicio = Math.max(h.inicio, hasta);
    if (h.fin > inicio) {
      libre -= h.fin - inicio;
      hasta = h.fin;
    }
  }
  return libre;
}

/**
 * Minutos de agenda abiertos en el mes: por profesional (franjas propias o del negocio), sin
 * francos, feriados (salvo `atiendeFeriados`) ni bloqueos. Se miden en tiempo real transcurrido,
 * así que un día con cambio de hora cuenta sus horas reales. No descuenta turnos.
 */
export function minutosDisponiblesDelMes(
  entrada: EntradaCapacidad & { mes: string; zonaHoraria: string },
): number {
  const { mes, zonaHoraria: zona } = entrada;
  parsearMes(mes);
  const ultimo = sumarDias(`${sumarMeses(mes, 1)}-01`, -1);
  return minutosDisponiblesEnRango({
    ...entrada,
    desde: `${mes}-01`,
    hasta: ultimo,
    zonaHoraria: zona,
  });
}

/** Igual que `minutosDisponiblesDelMes` pero para los días locales `desde`..`hasta` (ambos inclusive). */
export function minutosDisponiblesEnRango(
  entrada: EntradaCapacidad & { desde: FechaLocal; hasta: FechaLocal; zonaHoraria: string },
): number {
  const { zonaHoraria: zona } = entrada;
  validarZonaHoraria(zona);
  parsearFecha(entrada.desde, "desde");
  parsearFecha(entrada.hasta, "hasta");
  const feriados = new Set(entrada.feriados ?? []);
  const profesionales: readonly Profesional[] =
    entrada.profesionales && entrada.profesionales.length > 0
      ? entrada.profesionales
      : [{ id: "", servicioIds: [] }];
  const explicitos = entrada.profesionales && entrada.profesionales.length > 0;

  const bloqueos = (entrada.bloqueos ?? []).map((b) => {
    if ("desde" in b) {
      return {
        profesionalId: b.profesionalId,
        inicio: inicioDelDia(b.desde, zona),
        fin: inicioDelDia(sumarDias(b.hasta, 1), zona),
      };
    }
    return { profesionalId: b.profesionalId, inicio: b.inicio.getTime(), fin: b.fin.getTime() };
  });

  let total = 0;
  for (let fecha = entrada.desde; fecha <= entrada.hasta; fecha = sumarDias(fecha, 1)) {
    if (!entrada.atiendeFeriados && feriados.has(fecha)) continue;
    const dia = diaSemana(fecha);
    const medianoche = parsearFecha(fecha);
    for (const p of profesionales) {
      if (p.francos?.includes(fecha) || p.diasFranco?.includes(dia as never)) continue;
      const propios = bloqueos.filter(
        (b) => b.profesionalId === undefined || (explicitos && b.profesionalId === p.id),
      );
      for (const f of (p.franjas ?? entrada.franjas).filter((x) => x.dia === dia)) {
        const inicio = localAInstante(
          medianoche + minutosDeHora(f.desde, "franja.desde") * MIN_MS,
          zona,
        ).instante;
        const fin = localAInstante(
          medianoche + minutosDeHora(f.hasta, "franja.hasta") * MIN_MS,
          zona,
        ).instante;
        total += restar({ inicio, fin }, propios) / MIN_MS;
      }
    }
  }
  return Math.round(total);
}

/**
 * Turnos del mes por estado y ocupación = minutos de turnos que ocupan agenda (`reservado`,
 * `completado`, `ausente`) / minutos disponibles (ver `minutosDisponiblesDelMes`). Tope 1 si hay
 * turnos fuera de horario; `null` si no hay capacidad.
 */
export function turnosYOcupacion(entrada: EntradaMes & EntradaCapacidad): TurnosYOcupacion {
  const delMes = entrada.turnos.filter((t) => enMes(t, entrada.mes, entrada.zonaHoraria));
  const porEstado: Record<TurnoEstado, number> = {
    pendiente_sena: 0,
    reservado: 0,
    cancelado: 0,
    completado: 0,
    ausente: 0,
  };
  let ocupados = 0;
  for (const t of delMes) {
    porEstado[t.estado] += 1;
    if (ocupaAgenda(t)) ocupados += (t.fin.getTime() - t.inicio.getTime()) / MIN_MS;
  }
  const disponibles = minutosDisponiblesDelMes(entrada);
  return {
    total: delMes.length,
    porEstado,
    minutosOcupados: Math.round(ocupados),
    minutosDisponibles: disponibles,
    ocupacion: disponibles > 0 ? Math.min(1, ocupados / disponibles) : null,
  };
}

// ── Ausentismo ──────────────────────────────────────────────────────────────

export interface Ausentismo {
  ausentes: number;
  /** Turnos cerrados a los que sí vino (`completado`). */
  atendidos: number;
  /** ausentes / (completados + ausentes); `null` si no hubo turnos cerrados. */
  tasa: number | null;
  /** Suma del precio de los turnos `ausente` (plata que se dejó de ganar). */
  plataPerdida: number;
}

export function ausentismo(entrada: EntradaMes): Ausentismo {
  let ausentes = 0;
  let atendidos = 0;
  let perdida = 0;
  for (const t of entrada.turnos) {
    if (!enMes(t, entrada.mes, entrada.zonaHoraria)) continue;
    if (t.estado === "ausente") {
      ausentes += 1;
      perdida += t.precio;
    } else if (t.estado === "completado") atendidos += 1;
  }
  const cerrados = ausentes + atendidos;
  return {
    ausentes,
    atendidos,
    tasa: cerrados === 0 ? null : ausentes / cerrados,
    plataPerdida: perdida,
  };
}

// ── Días y horarios más pedidos ─────────────────────────────────────────────

export interface MasPedidos {
  dias: { dia: DiaClave; cantidad: number }[];
  /** Horarios por hora de reloj local de inicio ("18:00" agrupa 18:00–18:59). */
  horarios: { hora: string; cantidad: number }[];
}

export const TOP_POR_DEFECTO = 3;

/**
 * Días de la semana y horas de inicio con más turnos (hora local), de mayor a menor. Empates:
 * lunes primero / hora más temprana primero. `top` (por defecto 3) limita cada lista.
 */
export function masPedidos(entrada: EntradaMes & { top?: number }): MasPedidos {
  const top = entrada.top ?? TOP_POR_DEFECTO;
  if (!Number.isInteger(top) || top <= 0) throw new PanelError("top debe ser un entero positivo");
  const dias = new Map<number, number>();
  const horas = new Map<number, number>();
  for (const t of entrada.turnos) {
    if (!ocupaAgenda(t) || !enMes(t, entrada.mes, entrada.zonaHoraria)) continue;
    const i = t.inicio.getTime();
    const d = (diaSemana(fechaLocalDe(i, entrada.zonaHoraria)) + 6) % 7; // lunes = 0
    const h = Math.floor(minutosDelDiaLocal(i, entrada.zonaHoraria) / 60);
    dias.set(d, (dias.get(d) ?? 0) + 1);
    horas.set(h, (horas.get(h) ?? 0) + 1);
  }
  const ordenar = (m: Map<number, number>) =>
    [...m.entries()].sort((a, b) => b[1] - a[1] || a[0] - b[0]).slice(0, top);
  return {
    dias: ordenar(dias).map(([d, cantidad]) => ({ dia: DIAS[d] as DiaClave, cantidad })),
    horarios: ordenar(horas).map(([h, cantidad]) => ({
      hora: `${String(h).padStart(2, "0")}:00`,
      cantidad,
    })),
  };
}

// ── Clientes ────────────────────────────────────────────────────────────────

/**
 * Clientes con visitas en el mes: «nuevo» si su primer turno (que ocupa agenda) cae en el mes,
 * «recurrente» si ya tenía turnos antes del mes. Los turnos cancelados no cuentan.
 */
export function clientesNuevosVsRecurrentes(entrada: EntradaMes): {
  nuevos: number;
  recurrentes: number;
} {
  const { desde, hasta } = limitesDelMes(entrada.mes, entrada.zonaHoraria);
  const previos = new Set<string>();
  const enPeriodo = new Set<string>();
  for (const t of entrada.turnos) {
    if (!ocupaAgenda(t)) continue;
    const i = t.inicio.getTime();
    if (i < desde.getTime()) previos.add(t.clienteId);
    else if (i < hasta.getTime()) enPeriodo.add(t.clienteId);
  }
  let nuevos = 0;
  let recurrentes = 0;
  for (const c of enPeriodo) previos.has(c) ? recurrentes++ : nuevos++;
  return { nuevos, recurrentes };
}

export const DIAS_SIN_VENIR_POR_DEFECTO = 60;

export interface ClienteInactivo {
  clienteId: string;
  /** Turnos que ocupan agenda. */
  turnos: number;
  ultimoTurno: Date;
  diasSinVenir: number;
}

/**
 * Clientes con al menos 2 turnos (que ocupan agenda) y ningún turno —ni pasado ni futuro— en los
 * últimos `dias` (por defecto 60) hasta `ahora`. Exactamente `dias` días de 24 h desde el último
 * turno ya cuenta como «dejó de venir». Orden: el que hace más que no viene, primero.
 */
export function clientesQueDejaronDeVenir(entrada: {
  turnos: readonly TurnoPanel[];
  ahora: Date;
  dias?: number;
}): ClienteInactivo[] {
  const dias = entrada.dias ?? DIAS_SIN_VENIR_POR_DEFECTO;
  if (!Number.isInteger(dias) || dias <= 0)
    throw new PanelError("dias debe ser un entero positivo");
  const ahora = entrada.ahora.getTime();
  if (!Number.isFinite(ahora)) throw new PanelError("ahora: instante inválido");
  const porCliente = new Map<string, { n: number; ultimo: number }>();
  for (const t of entrada.turnos) {
    if (!ocupaAgenda(t)) continue;
    const i = t.inicio.getTime();
    const c = porCliente.get(t.clienteId) ?? { n: 0, ultimo: Number.NEGATIVE_INFINITY };
    porCliente.set(t.clienteId, { n: c.n + 1, ultimo: Math.max(c.ultimo, i) });
  }
  return [...porCliente.entries()]
    .filter(([, c]) => c.n >= 2 && ahora - c.ultimo >= dias * DIA_MS)
    .map(([clienteId, c]) => ({
      clienteId,
      turnos: c.n,
      ultimoTurno: new Date(c.ultimo),
      diasSinVenir: Math.floor((ahora - c.ultimo) / DIA_MS),
    }))
    .sort(
      (a, b) =>
        a.ultimoTurno.getTime() - b.ultimoTurno.getTime() || a.clienteId.localeCompare(b.clienteId),
    );
}
