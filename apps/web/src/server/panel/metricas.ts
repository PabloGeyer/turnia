import {
  type Ausentismo,
  type Bloqueo,
  type ClienteInactivo,
  ausentismo as calcularAusentismo,
  clientesNuevosVsRecurrentes,
  clientesQueDejaronDeVenir,
  DIAS_SIN_VENIR_POR_DEFECTO,
  type DiaSemana,
  type Franja,
  type IngresosDelMes,
  ingresosDelMes,
  limitesDelMes,
  type MasPedidos,
  masPedidos,
  type PagoPanel,
  type Profesional,
  type TurnoPanel,
  type TurnosYOcupacion,
  turnosYOcupacion,
} from "@turnia/core";
import {
  type DatosMetricas,
  leerCliente,
  leerDatosMetricas,
  schema,
  type TurnoParaMetricas,
  withTenant,
} from "@turnia/db";
import { eq } from "drizzle-orm";
import { type Ctx, type Db, esUuid } from "../conversaciones/bandeja";

/**
 * Estadísticas del panel (S2). Los datos crudos salen de `leerDatosMetricas` (`@turnia/db`, bajo
 * RLS: solo el negocio activo de la SESIÓN) y las cuentas las hacen las funciones puras de
 * `@turnia/core`. Todos los límites de mes son hora local del negocio.
 */

export const ZONA_HORARIA_POR_DEFECTO = "America/Argentina/Buenos_Aires";
const MESES_EN_SELECTOR = 12;
const MES_RE = /^(\d{4})-(0[1-9]|1[0-2])$/;
const DIA_MS = 86_400_000;
/** Ventana de la lista de inactivos: ~10 meses hacia atrás y ~3 hacia adelante (rango máximo de la lectura: 400 días). */
const INACTIVIDAD_ATRAS_DIAS = 300;
const INACTIVIDAD_ADELANTE_DIAS = 99;
const INACTIVOS_MAX = 20;

export function sumarMeses(mes: string, delta: number): string {
  const m = MES_RE.exec(mes);
  if (!m) throw new Error("mes inválido");
  const idx = Number(m[1]) * 12 + (Number(m[2]) - 1) + delta;
  return `${String(Math.floor(idx / 12)).padStart(4, "0")}-${String((idx % 12) + 1).padStart(2, "0")}`;
}

/** Mes (AAAA-MM) de la fecha local del negocio. */
export function mesActual(ahora: Date, zona: string): string {
  const partes = new Intl.DateTimeFormat("en-US", {
    timeZone: zona,
    year: "numeric",
    month: "2-digit",
  }).formatToParts(ahora);
  const valor = (tipo: string) => partes.find((p) => p.type === tipo)?.value ?? "";
  return `${valor("year").padStart(4, "0")}-${valor("month")}`;
}

/** El mes elegido si es AAAA-MM, no es futuro y es de 2000 en adelante; si no, el actual. */
export function resolverMes(valor: unknown, ahora: Date, zona: string): string {
  const actual = mesActual(ahora, zona);
  if (typeof valor !== "string" || !MES_RE.test(valor)) return actual;
  if (valor > actual || valor < "2000-01") return actual;
  return valor;
}

/** El mes actual y los 11 anteriores, del más nuevo al más viejo. */
export function mesesDisponibles(ahora: Date, zona: string): string[] {
  const actual = mesActual(ahora, zona);
  return Array.from({ length: MESES_EN_SELECTOR }, (_, i) => sumarMeses(actual, -i));
}

const formatoMes = new Intl.DateTimeFormat("es-AR", {
  month: "long",
  year: "numeric",
  timeZone: "UTC",
});

/** "marzo de 2026". */
export function etiquetaMes(mes: string): string {
  return formatoMes.format(new Date(`${mes}-15T12:00:00Z`));
}

// ── Armado de las entradas de las funciones puras ───────────────────────────

function aTurnoPanel(t: TurnoParaMetricas): TurnoPanel {
  return {
    id: t.id,
    estado: t.estado,
    inicio: t.inicio,
    fin: t.fin,
    precio: t.precio,
    clienteId: t.clienteId ?? "",
    profesionalId: t.profesionalId,
  };
}

const hhmm = (h: string) => h.slice(0, 5);
const aFranja = (f: DatosMetricas["franjas"][number]): Franja => ({
  dia: f.diaSemana as DiaSemana,
  desde: hhmm(f.desde),
  hasta: hhmm(f.hasta),
});

/** Misma lectura de horarios que el motor de turnos: franjas propias reemplazan a las del negocio. */
function capacidadDe(datos: DatosMetricas) {
  const franjas = datos.franjas.filter((f) => f.profesionalId === null).map(aFranja);
  const activos = datos.profesionales.filter((p) => p.activo);
  const profesionales: Profesional[] = activos.map((p) => {
    const propias = datos.franjas.filter((f) => f.profesionalId === p.id).map(aFranja);
    const base: Profesional = { id: p.id, servicioIds: [] };
    if (p.diasFranco.length > 0) base.diasFranco = p.diasFranco as DiaSemana[];
    return propias.length > 0 || p.horariosPropios ? { ...base, franjas: propias } : base;
  });
  const bloqueos: Bloqueo[] = datos.bloqueos.map((b) => ({
    ...(b.profesionalId ? { profesionalId: b.profesionalId } : {}),
    inicio: b.inicio,
    fin: b.fin,
  }));
  return {
    franjas,
    ...(profesionales.length > 0 ? { profesionales } : {}),
    bloqueos,
    // Igual que el motor de turnos: solo los feriados nacionales cierran el negocio.
    feriados: datos.feriados.filter((f) => f.tipo === "nacional").map((f) => f.fecha),
    atiendeFeriados: datos.config?.atiendeFeriados ?? false,
  };
}

/**
 * Turnos con cliente para las métricas de clientes. El primer turno de toda la historia
 * (`clientesPrimerTurno`) se suma como un turno más cuando es anterior a `desde`, así «nuevo» y
 * «recurrente» y «2 o más turnos» no dependen del rango leído.
 */
function turnosDeClientes(datos: DatosMetricas, desde: Date): TurnoPanel[] {
  const reales = datos.turnos.filter((t) => t.clienteId !== null).map(aTurnoPanel);
  const previos: TurnoPanel[] = datos.clientesPrimerTurno
    .filter((c) => c.primerInicio.getTime() < desde.getTime())
    .map((c, i) => ({
      id: `previo-${i}`,
      estado: "completado",
      inicio: c.primerInicio,
      fin: c.primerInicio,
      precio: 0,
      clienteId: c.clienteId,
      profesionalId: "",
    }));
  return [...reales, ...previos];
}

export interface MetricasMes {
  mes: string;
  mesAnterior: string;
  ingresos: IngresosDelMes;
  turnos: TurnosYOcupacion;
  ausentismo: Ausentismo;
  masPedidos: MasPedidos;
  clientes: { nuevos: number; recurrentes: number };
  dejaronDeVenir: ClienteInactivo[];
}

export function armarMetricas(entrada: {
  mes: string;
  ahora: Date;
  /** Lectura de `[inicio del mes anterior, fin del mes)`. */
  datos: DatosMetricas;
  /** Lectura de la ventana de inactividad alrededor de `ahora`. */
  datosInactividad: DatosMetricas;
}): MetricasMes {
  const { mes, ahora, datos, datosInactividad } = entrada;
  const zonaHoraria = datos.config?.zonaHoraria ?? ZONA_HORARIA_POR_DEFECTO;
  const turnos = datos.turnos.map(aTurnoPanel);
  const pagos = datos.pagos.map((p) => ({
    turnoId: p.turnoId,
    monto: p.monto,
    estado: p.estado as PagoPanel["estado"],
  }));
  const base = { turnos, mes, zonaHoraria };
  const { desde: inicioMes } = limitesDelMes(mes, zonaHoraria);
  const ventanaInactividad = new Date(ahora.getTime() - INACTIVIDAD_ATRAS_DIAS * DIA_MS);
  return {
    mes,
    mesAnterior: sumarMeses(mes, -1),
    ingresos: ingresosDelMes({ ...base, pagos }),
    turnos: turnosYOcupacion({ ...base, ...capacidadDe(datos) }),
    ausentismo: calcularAusentismo(base),
    masPedidos: masPedidos(base),
    clientes: clientesNuevosVsRecurrentes({
      turnos: turnosDeClientes(datos, inicioMes),
      mes,
      zonaHoraria,
    }),
    dejaronDeVenir: clientesQueDejaronDeVenir({
      turnos: turnosDeClientes(datosInactividad, ventanaInactividad),
      ahora,
      dias: DIAS_SIN_VENIR_POR_DEFECTO,
    }),
  };
}

// ── Carga (con la base) ─────────────────────────────────────────────────────

export interface ClienteQueDejoDeVenir {
  clienteId: string;
  /** Texto plano del cliente: se renderiza como texto, nunca como HTML. */
  nombre: string | null;
  telefono: string | null;
  turnos: number;
  ultimoTurno: Date;
  diasSinVenir: number;
}

export interface MetricasPanel extends Omit<MetricasMes, "dejaronDeVenir"> {
  zonaHoraria: string;
  dejaronDeVenir: ClienteQueDejoDeVenir[];
  /** Cuántos dejaron de venir en total (la lista muestra los primeros). */
  totalDejaronDeVenir: number;
}

async function leerZona(db: Db, ctx: Ctx): Promise<string> {
  const filas = await withTenant(db, ctx, (tx) =>
    tx
      .select({ zonaHoraria: schema.configTurnos.zonaHoraria })
      .from(schema.configTurnos)
      .where(eq(schema.configTurnos.negocioId, ctx.negocioId)),
  );
  return filas[0]?.zonaHoraria ?? ZONA_HORARIA_POR_DEFECTO;
}

/** Métricas del mes elegido (o el actual) del negocio de la sesión, comparadas con el mes anterior. */
export async function cargarMetricas(
  db: Db,
  ctx: Ctx,
  entrada: { mes?: unknown; ahora: Date },
): Promise<MetricasPanel> {
  const zona = await leerZona(db, ctx);
  const mes = resolverMes(entrada.mes, entrada.ahora, zona);
  const desde = limitesDelMes(sumarMeses(mes, -1), zona).desde;
  const hasta = limitesDelMes(mes, zona).hasta;
  const datos = await leerDatosMetricas(db, ctx, { desde, hasta });
  const datosInactividad = await leerDatosMetricas(db, ctx, {
    desde: new Date(entrada.ahora.getTime() - INACTIVIDAD_ATRAS_DIAS * DIA_MS),
    hasta: new Date(entrada.ahora.getTime() + INACTIVIDAD_ADELANTE_DIAS * DIA_MS),
  });
  const m = armarMetricas({ mes, ahora: entrada.ahora, datos, datosInactividad });

  // Nombres: se leen bajo RLS (un id ajeno se ve inexistente) y los clientes borrados se omiten.
  const dejaron: ClienteQueDejoDeVenir[] = [];
  for (const c of m.dejaronDeVenir.slice(0, INACTIVOS_MAX * 2)) {
    if (dejaron.length >= INACTIVOS_MAX) break;
    if (!esUuid(c.clienteId)) continue;
    const cliente = await leerCliente(db, ctx, c.clienteId);
    if (!cliente || cliente.borradoAt !== null) continue;
    dejaron.push({
      clienteId: c.clienteId,
      nombre: cliente.nombre,
      telefono: cliente.telefono,
      turnos: c.turnos,
      ultimoTurno: c.ultimoTurno,
      diasSinVenir: c.diasSinVenir,
    });
  }
  const { dejaronDeVenir: _omitido, ...resto } = m;
  return {
    ...resto,
    zonaHoraria: zona,
    dejaronDeVenir: dejaron,
    totalDejaronDeVenir: m.dejaronDeVenir.length,
  };
}
