import {
  diaSemana,
  inicioDelDia,
  localAInstante,
  parsearFecha,
  sumarDias,
  validarZonaHoraria,
} from "./tiempo.js";
import {
  ANTICIPACION_MAX_DIAS_POR_DEFECTO,
  ANTICIPACION_MIN_POR_DEFECTO,
  DisponibilidadError,
  type DisponibilidadInput,
  type Franja,
  GRILLA_MIN_POR_DEFECTO,
  type Slot,
  ZONA_HORARIA_POR_DEFECTO,
} from "./types.js";

const MIN_MS = 60_000;
const DIA_MS = 86_400_000;
const MAX_DIAS_CONSULTA = 366;

interface Intervalo {
  inicio: number;
  fin: number;
}

export function minutosDeHora(hora: string, campo: string): number {
  const m = /^(\d{2}):(\d{2})$/.exec(hora);
  const h = m ? Number(m[1]) : -1;
  const min = m ? Number(m[2]) : -1;
  if (!m || min > 59 || h > 24 || (h === 24 && min > 0)) {
    throw new DisponibilidadError(`${campo}: hora inválida "${hora}" (se espera HH:MM)`);
  }
  return h * 60 + min;
}

function enteroPositivo(valor: number, campo: string): void {
  if (!Number.isInteger(valor) || valor <= 0) {
    throw new DisponibilidadError(`${campo} debe ser un entero positivo (recibido ${valor})`);
  }
}

function enteroNoNegativo(valor: number, campo: string): void {
  if (!Number.isInteger(valor) || valor < 0) {
    throw new DisponibilidadError(`${campo} debe ser un entero no negativo (recibido ${valor})`);
  }
}

function validarInstante(d: Date, campo: string): number {
  const t = d instanceof Date ? d.getTime() : Number.NaN;
  if (Number.isNaN(t)) throw new DisponibilidadError(`${campo}: instante inválido`);
  return t;
}

function validarFranjas(franjas: readonly Franja[], campo: string): void {
  for (const f of franjas) {
    if (!Number.isInteger(f.dia) || f.dia < 0 || f.dia > 6) {
      throw new DisponibilidadError(`${campo}: franja con día inválido ${f.dia} (0-6)`);
    }
    if (minutosDeHora(f.desde, `${campo}.desde`) >= minutosDeHora(f.hasta, `${campo}.hasta`)) {
      throw new DisponibilidadError(
        `${campo}: franja con desde (${f.desde}) igual o anterior a hasta (${f.hasta}) invertida`,
      );
    }
  }
}

function solapa(a: Intervalo, b: Intervalo): boolean {
  return a.inicio < b.fin && b.inicio < a.fin;
}

/**
 * Pure availability engine. Computes the bookable slots of a servicio over a
 * local date range.
 *
 * A start time is offered for a professional when, all at once:
 * - the professional performs the servicio (S7) and is not off (franco);
 * - the date is not a feriado, unless `atiendeFeriados` (S9);
 * - the start is on the local-time grid (S6) and servicio + margen fit entirely
 *   inside one franja — the professional's own franjas replace the negocio's (S5);
 * - `ahora + anticipacionMin <= inicio <= ahora + anticipacionMax` (S8, both
 *   bounds inclusive);
 * - [inicio, inicio + duracion + margen) overlaps no bloqueo and no turno
 *   ocupado of that professional. Intervals are half-open: touching is allowed;
 * - the start exists in local time (DST gap hours are skipped; a repeated hour
 *   is offered once, at its first occurrence).
 *
 * The slot's `fin` is `inicio + duracion` (margin is never shown to the client).
 */
export function calcularDisponibilidad(input: DisponibilidadInput): Slot[] {
  const { negocio, consulta } = input;
  const zona = negocio.zonaHoraria ?? ZONA_HORARIA_POR_DEFECTO;
  validarZonaHoraria(zona);
  const grilla = negocio.grillaMin ?? GRILLA_MIN_POR_DEFECTO;
  enteroPositivo(grilla, "grillaMin");
  const minMin = negocio.anticipacionMinMin ?? ANTICIPACION_MIN_POR_DEFECTO;
  enteroNoNegativo(minMin, "anticipacionMinMin");
  const maxDias = negocio.anticipacionMaxDias ?? ANTICIPACION_MAX_DIAS_POR_DEFECTO;
  enteroNoNegativo(maxDias, "anticipacionMaxDias");
  const atiendeFeriados = negocio.atiendeFeriados ?? false;
  validarFranjas(negocio.franjas, "negocio");

  for (const s of input.servicios) {
    enteroPositivo(s.duracionMin, `servicio ${s.id}: duracionMin`);
    enteroNoNegativo(s.margenMin ?? 0, `servicio ${s.id}: margenMin`);
  }
  for (const p of input.profesionales) {
    if (p.franjas) validarFranjas(p.franjas, `profesional ${p.id}`);
    for (const f of p.francos ?? []) parsearFecha(f, `profesional ${p.id}: franco`);
  }

  const servicio = input.servicios.find((s) => s.id === consulta.servicioId);
  if (!servicio) throw new DisponibilidadError(`servicio desconocido: ${consulta.servicioId}`);
  const cualquiera = consulta.profesionalId === "cualquiera";
  if (!cualquiera && !input.profesionales.some((p) => p.id === consulta.profesionalId)) {
    throw new DisponibilidadError(`profesional desconocido: ${consulta.profesionalId}`);
  }

  const ahora = validarInstante(consulta.ahora, "consulta.ahora (ahora)");
  const primerDia = parsearFecha(consulta.desde, "consulta.desde");
  const ultimoDia = parsearFecha(consulta.hasta, "consulta.hasta");
  if (ultimoDia < primerDia) {
    throw new DisponibilidadError(
      `consulta.hasta (${consulta.hasta}) es anterior a consulta.desde (${consulta.desde})`,
    );
  }
  if ((ultimoDia - primerDia) / DIA_MS + 1 > MAX_DIAS_CONSULTA) {
    throw new DisponibilidadError(`el rango de consulta supera ${MAX_DIAS_CONSULTA} días`);
  }

  const feriados = new Set(input.feriados ?? []);
  for (const f of feriados) parsearFecha(f, "feriado");

  // Bloqueos -> instant intervals, optionally tied to a professional.
  const bloqueos = (input.bloqueos ?? []).map((b) => {
    if ("desde" in b) {
      const d = parsearFecha(b.desde, "bloqueo.desde");
      const h = parsearFecha(b.hasta, "bloqueo.hasta");
      if (h < d)
        throw new DisponibilidadError(
          `bloqueo: hasta (${b.hasta}) es anterior a desde (${b.desde})`,
        );
      return {
        profesionalId: b.profesionalId,
        inicio: inicioDelDia(b.desde, zona),
        fin: inicioDelDia(sumarDias(b.hasta, 1), zona),
      };
    }
    const inicio = validarInstante(b.inicio, "bloqueo.inicio");
    const fin = validarInstante(b.fin, "bloqueo.fin");
    if (fin <= inicio) throw new DisponibilidadError("bloqueo: fin debe ser posterior a inicio");
    return { profesionalId: b.profesionalId, inicio, fin };
  });

  const ocupados = (input.turnosOcupados ?? []).map((t) => {
    const inicio = validarInstante(t.inicio, "turno ocupado.inicio");
    const fin = validarInstante(t.fin, "turno ocupado.fin");
    if (fin <= inicio)
      throw new DisponibilidadError("turno ocupado: fin debe ser posterior a inicio");
    return { profesionalId: t.profesionalId, inicio, fin };
  });

  const candidatos = input.profesionales.filter(
    (p) => (cualquiera || p.id === consulta.profesionalId) && p.servicioIds.includes(servicio.id),
  );

  const duracionMs = servicio.duracionMin * MIN_MS;
  const ocupaMs = (servicio.duracionMin + (servicio.margenMin ?? 0)) * MIN_MS;
  const minimo = ahora + minMin * MIN_MS;
  const maximo = ahora + maxDias * DIA_MS;
  const porInicio = new Map<number, Set<string>>();

  for (let fecha = consulta.desde; parsearFecha(fecha) <= ultimoDia; fecha = sumarDias(fecha, 1)) {
    if (!atiendeFeriados && feriados.has(fecha)) continue;
    const dia = diaSemana(fecha);
    const medianoche = parsearFecha(fecha);

    for (const p of candidatos) {
      if (p.francos?.includes(fecha) || p.diasFranco?.includes(dia as never)) continue;
      const franjas = (p.franjas ?? negocio.franjas).filter((f) => f.dia === dia);
      const propios = {
        bloqueos: bloqueos.filter((b) => b.profesionalId === undefined || b.profesionalId === p.id),
        turnos: ocupados.filter((t) => t.profesionalId === p.id),
      };

      for (const franja of franjas) {
        const desdeMin = minutosDeHora(franja.desde, "franja.desde");
        const hastaMin = minutosDeHora(franja.hasta, "franja.hasta");
        const franjaInicio = localAInstante(medianoche + desdeMin * MIN_MS, zona).instante;
        const franjaFin = localAInstante(medianoche + hastaMin * MIN_MS, zona).instante;

        for (let m = Math.ceil(desdeMin / grilla) * grilla; m < hastaMin; m += grilla) {
          const local = localAInstante(medianoche + m * MIN_MS, zona);
          if (!local.existe) continue;
          const inicio = local.instante;
          if (inicio < franjaInicio || inicio + ocupaMs > franjaFin) continue;
          if (inicio < minimo || inicio > maximo) continue;
          const ocupacion = { inicio, fin: inicio + ocupaMs };
          if (propios.bloqueos.some((b) => solapa(ocupacion, b))) continue;
          if (propios.turnos.some((t) => solapa(ocupacion, t))) continue;
          const ids = porInicio.get(inicio) ?? new Set<string>();
          ids.add(p.id);
          porInicio.set(inicio, ids);
        }
      }
    }
  }

  return [...porInicio.entries()]
    .sort(([a], [b]) => a - b)
    .map(([inicio, ids]) => ({
      inicio: new Date(inicio),
      fin: new Date(inicio + duracionMs),
      profesionalIds: [...ids].sort(),
    }));
}
