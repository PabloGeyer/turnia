import { createHash } from "node:crypto";
import {
  type Cambio,
  type ConfigNegocio,
  ConfigNegocioSchema,
  configVacia,
  DIAS,
  type DiaClave,
  diffConfig,
  type HorariosConfig,
  type InfoNegocioConfig,
  InfoNegocioSchema,
  MEDIOS_DE_PAGO,
} from "@turnia/core";
import { and, eq, inArray, isNull, or, sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { sqlstateDe, type TenantContext } from "./reservas.js";
import * as schema from "./schema.js";
import { assertUuid, withTenant } from "./tenant.js";

type Db = NodePgDatabase<typeof schema>;

// ---------------------------------------------------------------------------
// Domain errors
// ---------------------------------------------------------------------------

export type ConfigCodigo =
  /** Only an owner of the active negocio may apply a configuration. */
  | "solo_owner"
  /** The usuario is not a member of the negocio (reads). */
  | "sin_acceso"
  /** The configuration changed since the proposal was made (optimistic version check). */
  | "version_desactualizada"
  /** The proposal does not satisfy `ConfigNegocioSchema`; see `mensajes`. */
  | "propuesta_invalida"
  /** Any other database error; details are withheld. */
  | "error_base";

/** Expected, recoverable failure of a configuration operation. `codigo` is stable; messages are Spanish. */
export class ConfigError extends Error {
  constructor(
    readonly codigo: ConfigCodigo,
    message: string,
    /** Validation messages (Spanish), only for `propuesta_invalida`. */
    readonly mensajes: readonly string[] = [],
  ) {
    super(message);
    this.name = "ConfigError";
  }
}

const MSG_SOLO_OWNER = "Solo el dueño del negocio puede cambiar la configuración";
const MSG_ERROR_BASE = "No pudimos procesar la configuración. Probá de nuevo.";

/** Maps raw database errors to `ConfigError`; never leaks SQL text, SQLSTATEs or constraint names. */
export function traducirErrorConfig(error: unknown): unknown {
  if (error instanceof ConfigError) return error;
  const code = sqlstateDe(error);
  if (code === "42501") return new ConfigError("solo_owner", MSG_SOLO_OWNER);
  const message = error instanceof Error ? error.message : "";
  if ((code !== undefined && /^[0-9A-Z]{5}$/.test(code)) || message.startsWith("Failed query")) {
    return new ConfigError("error_base", MSG_ERROR_BASE);
  }
  return error;
}

// ---------------------------------------------------------------------------
// Canonical form
// ---------------------------------------------------------------------------

const DIA_NUM: Record<DiaClave, number> = {
  dom: 0,
  lun: 1,
  mar: 2,
  mie: 3,
  jue: 4,
  vie: 5,
  sab: 6,
};
const DIA_DE_NUM = Object.fromEntries(DIAS.map((d) => [DIA_NUM[d], d])) as Record<number, DiaClave>;

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function canonHorarios(h: HorariosConfig): HorariosConfig {
  const out: HorariosConfig = {};
  for (const dia of DIAS) {
    const lista = h[dia] ?? [];
    if (lista.length === 0) continue;
    out[dia] = lista
      .map((f) => ({ desde: f.desde, hasta: f.hasta }))
      .sort((a, b) => cmp(a.desde, b.desde) || cmp(a.hasta, b.hasta));
  }
  return out;
}

function sumarDia(fecha: string, dias: number): string {
  const [y, m, d] = fecha.split("-").map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1, d + dias)).toISOString().slice(0, 10);
}

type BloqueoCanon = ConfigNegocio["bloqueos"][number];

/** A bloqueo from midnight to midnight is a whole-day bloqueo: "AAAA-MM-DD" → "AAAA-MM-DD" (inclusive). */
function canonBloqueo(b: BloqueoCanon): BloqueoCanon {
  let { desde, hasta } = b;
  if (desde.endsWith("T00:00") && hasta.endsWith("T00:00")) {
    desde = desde.slice(0, 10);
    hasta = sumarDia(hasta.slice(0, 10), -1);
  }
  return {
    desde,
    hasta,
    ...(b.profesional !== undefined ? { profesional: b.profesional } : {}),
    motivo: b.motivo,
  };
}

const claveBloqueo = (b: BloqueoCanon): string => `${b.profesional ?? ""}|${b.desde}|${b.hasta}`;

/**
 * Canonical info: `undefined` when nothing is loaded (an empty info equals an absent one, like `infoDe`);
 * otherwise payment methods in the order of the closed list and datos útiles sorted by pregunta.
 */
function canonInfo(info: InfoNegocioConfig | undefined): InfoNegocioConfig | undefined {
  if (info === undefined) return undefined;
  const medios = MEDIOS_DE_PAGO.filter((m) => info.mediosDePago.includes(m));
  const datos = [...info.datosUtiles]
    .map((d) => ({ pregunta: d.pregunta, respuesta: d.respuesta }))
    .sort((a, b) => cmp(a.pregunta, b.pregunta));
  if (
    info.direccion === undefined &&
    info.comoLlegar === undefined &&
    medios.length === 0 &&
    datos.length === 0
  ) {
    return undefined;
  }
  return {
    ...(info.direccion !== undefined ? { direccion: info.direccion } : {}),
    ...(info.comoLlegar !== undefined ? { comoLlegar: info.comoLlegar } : {}),
    mediosDePago: medios,
    ...(info.otroMedioDePago !== undefined ? { otroMedioDePago: info.otroMedioDePago } : {}),
    datosUtiles: datos,
  };
}

type SenaForma = { tipo: string; valor?: number | undefined };
const sinUndefined = (s: SenaForma) => ({
  tipo: s.tipo,
  ...(s.valor !== undefined ? { valor: s.valor } : {}),
});

/**
 * The one shape in which configurations are stored, read back, diffed and versioned: collections
 * sorted by `clave`, days in week order without empty days, weekly francos in week order, whole-day
 * bloqueos in date form and duplicates removed. Idempotent. `leerConfig` always returns this shape.
 */
export function canonicalizarConfig(c: ConfigNegocio): ConfigNegocio {
  const bloqueos = new Map<string, BloqueoCanon>();
  for (const b of c.bloqueos.map(canonBloqueo)) {
    if (!bloqueos.has(claveBloqueo(b))) bloqueos.set(claveBloqueo(b), b);
  }
  const info = canonInfo(c.info);
  return {
    zonaHoraria: c.zonaHoraria,
    anticipacion: { minMinutos: c.anticipacion.minMinutos, maxDias: c.anticipacion.maxDias },
    atiendeFeriados: c.atiendeFeriados,
    sena: {
      ...sinUndefined(c.sena),
      reembolsableHastaHoras: c.sena.reembolsableHastaHoras,
    } as ConfigNegocio["sena"],
    servicios: [...c.servicios]
      .sort((a, b) => cmp(a.clave, b.clave))
      .map((s) => ({
        clave: s.clave,
        nombre: s.nombre,
        duracionMin: s.duracionMin,
        precio: s.precio,
        margenMin: s.margenMin,
        sena: sinUndefined(s.sena) as ConfigNegocio["servicios"][number]["sena"],
        activo: s.activo,
      })),
    profesionales: [...c.profesionales]
      .sort((a, b) => cmp(a.clave, b.clave))
      .map((p) => ({
        clave: p.clave,
        nombre: p.nombre,
        servicios: [...p.servicios].sort(cmp),
        ...(p.horarios !== undefined ? { horarios: canonHorarios(p.horarios) } : {}),
        francos: DIAS.filter((d) => p.francos.includes(d)),
        activo: p.activo,
      })),
    horarios: canonHorarios(c.horarios),
    bloqueos: [...bloqueos.values()].sort((a, b) => cmp(claveBloqueo(a), claveBloqueo(b))),
    ...(info !== undefined ? { info } : {}),
  };
}

function ordenar(valor: unknown): unknown {
  if (Array.isArray(valor)) return valor.map(ordenar);
  if (valor !== null && typeof valor === "object") {
    return Object.fromEntries(
      Object.entries(valor as Record<string, unknown>)
        .filter(([, v]) => v !== undefined)
        .sort(([a], [b]) => cmp(a, b))
        .map(([k, v]) => [k, ordenar(v)]),
    );
  }
  return valor;
}

/**
 * Opaque version token: SHA-256 (first 32 hex chars) of the canonical configuration with sorted
 * keys. It is derived from the stored rows themselves, so it changes whenever ANY config row
 * changes (even by direct SQL) and needs no bookkeeping column. Two states with equal content
 * share a version, which is harmless: the version only guards against applying a proposal built
 * on content that is no longer there.
 */
export function versionDe(config: ConfigNegocio): string {
  return createHash("sha256")
    .update(JSON.stringify(ordenar(canonicalizarConfig(config))))
    .digest("hex")
    .slice(0, 32);
}

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

const hhmm = (t: string): string => t.slice(0, 5);

interface BloqueoFila {
  id: string;
  profesionalId: string | null;
  desde: string;
  hasta: string;
  motivo: string;
}

/** Bloqueos with their ends as local wall-clock strings of the negocio's zone ("AAAA-MM-DDTHH:MM"). */
async function leerBloqueos(tx: Db, negocioId: string, zona: string): Promise<BloqueoFila[]> {
  const res = await tx.execute(sql`
    select id,
           profesional_id as "profesionalId",
           to_char(inicio at time zone ${zona}::text, 'YYYY-MM-DD"T"HH24:MI') as desde,
           to_char(fin at time zone ${zona}::text, 'YYYY-MM-DD"T"HH24:MI') as hasta,
           coalesce(motivo, '') as motivo
    from bloqueo
    where negocio_id = ${negocioId}
    order by inicio, fin, id`);
  return res.rows as unknown as BloqueoFila[];
}

/** The stored info, validated with core's schema; a row edited by hand into an invalid shape is an `error_base`. */
function infoGuardada(raw: unknown): { info?: InfoNegocioConfig } {
  if (raw === null || raw === undefined) return {};
  const r = InfoNegocioSchema.safeParse(raw);
  if (!r.success) throw new ConfigError("error_base", MSG_ERROR_BASE);
  return { info: r.data };
}

async function leerEnTx(tx: Db, negocioId: string): Promise<ConfigNegocio> {
  const [cfg] = await tx
    .select()
    .from(schema.configTurnos)
    .where(eq(schema.configTurnos.negocioId, negocioId));
  const base = configVacia();
  const servicios = await tx
    .select()
    .from(schema.servicio)
    .where(eq(schema.servicio.negocioId, negocioId));
  const profesionales = await tx
    .select()
    .from(schema.profesional)
    .where(eq(schema.profesional.negocioId, negocioId));
  const enlaces = await tx
    .select()
    .from(schema.profesionalServicio)
    .where(eq(schema.profesionalServicio.negocioId, negocioId));
  const franjas = await tx
    .select()
    .from(schema.franjaHoraria)
    .where(eq(schema.franjaHoraria.negocioId, negocioId));
  const zona = cfg?.zonaHoraria ?? base.zonaHoraria;
  const bloqueos = await leerBloqueos(tx, negocioId, zona);

  const claveServicio = new Map(servicios.map((s) => [s.id, s.clave]));
  const claveProfesional = new Map(profesionales.map((p) => [p.id, p.clave]));
  const horariosDe = (profesionalId: string | null): HorariosConfig => {
    const h: HorariosConfig = {};
    for (const f of franjas.filter((x) => x.profesionalId === profesionalId)) {
      const dia = DIA_DE_NUM[f.diaSemana] as DiaClave;
      const lista = h[dia] ?? [];
      lista.push({ desde: hhmm(f.desde), hasta: hhmm(f.hasta) });
      h[dia] = lista;
    }
    return h;
  };

  const config: ConfigNegocio = {
    zonaHoraria: zona,
    anticipacion: cfg
      ? { minMinutos: cfg.anticipacionMinMinutos, maxDias: cfg.anticipacionMaxDias }
      : base.anticipacion,
    atiendeFeriados: cfg?.atiendeFeriados ?? base.atiendeFeriados,
    sena: cfg
      ? {
          tipo: cfg.senaTipo,
          ...(cfg.senaValor !== null ? { valor: cfg.senaValor } : {}),
          reembolsableHastaHoras: cfg.senaReembolsableHastaHoras,
        }
      : base.sena,
    servicios: servicios.map((s) => ({
      clave: s.clave,
      nombre: s.nombre,
      duracionMin: s.duracionMin,
      precio: s.precio,
      margenMin: s.margenMin,
      sena: { tipo: s.senaTipo, ...(s.senaValor !== null ? { valor: s.senaValor } : {}) },
      activo: s.activo,
    })),
    profesionales: profesionales.map((p) => ({
      clave: p.clave,
      nombre: p.nombre,
      servicios: enlaces
        .filter((e) => e.profesionalId === p.id)
        .map((e) => claveServicio.get(e.servicioId) as string),
      ...(p.horariosPropios ? { horarios: horariosDe(p.id) } : {}),
      francos: p.diasFranco.map((n) => DIA_DE_NUM[n] as DiaClave),
      activo: p.activo,
    })),
    horarios: horariosDe(null),
    bloqueos: bloqueos.map((b) => ({
      desde: b.desde,
      hasta: b.hasta,
      ...(b.profesionalId !== null
        ? { profesional: claveProfesional.get(b.profesionalId) as string }
        : {}),
      motivo: b.motivo,
    })),
    ...infoGuardada(cfg?.info),
  };
  return canonicalizarConfig(config);
}

async function esMiembro(tx: Db, negocioId: string): Promise<boolean> {
  const res = await tx.execute(sql`select es_miembro(${negocioId}::uuid) as ok`);
  return (res.rows[0] as { ok?: boolean } | undefined)?.ok === true;
}

async function esOwner(tx: Db, negocioId: string): Promise<boolean> {
  const res = await tx.execute(sql`select es_owner(${negocioId}::uuid) as ok`);
  return (res.rows[0] as { ok?: boolean } | undefined)?.ok === true;
}

/** A usuario/negocio id that is not a UUID can never be a member of anything: `sin_acceso`. */
function validarContexto(ctx: TenantContext): void {
  try {
    assertUuid(ctx.usuarioId, "usuarioId");
    assertUuid(ctx.negocioId, "negocioId");
  } catch {
    throw new ConfigError("sin_acceso", "No tenés acceso a la configuración de este negocio");
  }
}

export interface ConfigLeida {
  config: ConfigNegocio;
  /** Opaque token to pass back as `versionEsperada` when applying a proposal built on this config. */
  version: string;
}

/**
 * Reads the full configuration of the active negocio in the canonical shape of `ConfigNegocio`
 * (servicios and profesionales identified by `clave`). A negocio that never configured anything
 * returns `configVacia()`. Any member (owner or staff) may read; others get `sin_acceso`.
 */
export async function leerConfig(db: Db, ctx: TenantContext): Promise<ConfigLeida> {
  validarContexto(ctx);
  try {
    return await withTenant(db, ctx, async (tx) => {
      if (!(await esMiembro(tx, ctx.negocioId))) {
        throw new ConfigError("sin_acceso", "No tenés acceso a la configuración de este negocio");
      }
      const config = await leerEnTx(tx, ctx.negocioId);
      return { config, version: versionDe(config) };
    });
  } catch (error) {
    throw traducirErrorConfig(error);
  }
}

// ---------------------------------------------------------------------------
// Applying
// ---------------------------------------------------------------------------

export interface PropuestaConfig {
  /** Untrusted: validated with `ConfigNegocioSchema`. */
  propuesta: unknown;
  /** The `version` returned by `leerConfig` when the proposal was built. */
  versionEsperada: string;
}

/** An entity the proposal removed but that was kept (inactive) because turnos reference it. */
export interface EntidadDesactivada {
  entidad: "servicio" | "profesional";
  clave: string;
  nombre: string;
  /** Turnos `reservado` that start in the future. */
  turnosFuturos: number;
}

export interface ConfigAplicada {
  /** Version of the configuration after applying. */
  version: string;
  /** Changes between the stored configuration and the proposal (what the comerciante confirmed). */
  cambios: Cambio[];
  /** Servicios/profesionales removed by the proposal that have turnos: kept with `activo = false`. */
  desactivados: EntidadDesactivada[];
}

function mensajesDe(error: {
  issues: readonly { path: readonly PropertyKey[]; message: string }[];
}): string[] {
  const vistos = new Set<string>();
  for (const iss of error.issues) {
    const ruta = iss.path.map(String).join(".");
    vistos.add(ruta ? `${ruta}: ${iss.message}` : iss.message);
  }
  return [...vistos];
}

function parsearPropuesta(propuesta: unknown): ConfigNegocio {
  if (propuesta === null || typeof propuesta !== "object" || Array.isArray(propuesta)) {
    throw new ConfigError(
      "propuesta_invalida",
      "La propuesta no es válida: tiene que ser un objeto de configuración",
      ["La propuesta debe ser un objeto de configuración"],
    );
  }
  const r = ConfigNegocioSchema.safeParse(propuesta);
  if (!r.success) {
    const mensajes = mensajesDe(r.error);
    throw new ConfigError(
      "propuesta_invalida",
      `La propuesta no es válida:\n- ${mensajes.join("\n- ")}`,
      mensajes,
    );
  }
  return r.data;
}

function iguales(a: readonly unknown[], b: readonly unknown[]): boolean {
  return a.length === b.length && a.every((x, i) => x === b[i]);
}

async function contarTurnos(
  tx: Db,
  negocioId: string,
  columna: "servicio_id" | "profesional_id",
  id: string,
): Promise<{ total: number; futuros: number }> {
  const res = await tx.execute(
    sql`select count(*)::int as total,
               (count(*) filter (where inicio > now() and estado in ('reservado', 'pendiente_sena')))::int as futuros
        from turno
        where negocio_id = ${negocioId} and ${sql.raw(columna)} = ${id}`,
  );
  const fila = res.rows[0] as { total: number; futuros: number };
  return { total: fila.total, futuros: fila.futuros };
}

async function escribir(
  tx: Db,
  negocioId: string,
  deseado: ConfigNegocio,
): Promise<EntidadDesactivada[]> {
  const desactivados: EntidadDesactivada[] = [];

  // config_turnos
  const fila = {
    zonaHoraria: deseado.zonaHoraria,
    anticipacionMinMinutos: deseado.anticipacion.minMinutos,
    anticipacionMaxDias: deseado.anticipacion.maxDias,
    atiendeFeriados: deseado.atiendeFeriados,
    senaTipo: deseado.sena.tipo,
    senaValor: deseado.sena.valor ?? null,
    senaReembolsableHastaHoras: deseado.sena.reembolsableHastaHoras,
    info: deseado.info ?? null,
  };
  await tx
    .insert(schema.configTurnos)
    .values({ negocioId, ...fila })
    .onConflictDoUpdate({ target: schema.configTurnos.negocioId, set: fila });

  // servicio: update/insert by clave; removed ones are deleted, or deactivated when turnos reference them.
  const servicios = await tx
    .select()
    .from(schema.servicio)
    .where(eq(schema.servicio.negocioId, negocioId));
  const servicioPorClave = new Map(servicios.map((s) => [s.clave, s]));
  const servicioId = new Map<string, string>();
  for (const s of deseado.servicios) {
    const valores = {
      nombre: s.nombre,
      duracionMin: s.duracionMin,
      precio: s.precio,
      margenMin: s.margenMin,
      senaTipo: s.sena.tipo,
      senaValor: s.sena.valor ?? null,
      activo: s.activo,
    };
    const previo = servicioPorClave.get(s.clave);
    if (previo) {
      servicioId.set(s.clave, previo.id);
      const cambio = (Object.keys(valores) as (keyof typeof valores)[]).some(
        (k) => previo[k] !== valores[k],
      );
      if (cambio) {
        await tx.update(schema.servicio).set(valores).where(eq(schema.servicio.id, previo.id));
      }
    } else {
      const [nuevo] = await tx
        .insert(schema.servicio)
        .values({ negocioId, clave: s.clave, ...valores })
        .returning({ id: schema.servicio.id });
      servicioId.set(s.clave, (nuevo as { id: string }).id);
    }
  }
  const clavesServicio = new Set(deseado.servicios.map((s) => s.clave));
  for (const previo of [...servicios].sort((a, b) => cmp(a.clave, b.clave))) {
    if (clavesServicio.has(previo.clave)) continue;
    const { total, futuros } = await contarTurnos(tx, negocioId, "servicio_id", previo.id);
    if (total === 0) {
      await tx.delete(schema.servicio).where(eq(schema.servicio.id, previo.id));
      continue;
    }
    if (previo.activo) {
      await tx
        .update(schema.servicio)
        .set({ activo: false })
        .where(eq(schema.servicio.id, previo.id));
    }
    desactivados.push({
      entidad: "servicio",
      clave: previo.clave,
      nombre: previo.nombre,
      turnosFuturos: futuros,
    });
  }

  // profesional
  const profesionales = await tx
    .select()
    .from(schema.profesional)
    .where(eq(schema.profesional.negocioId, negocioId));
  const profesionalPorClave = new Map(profesionales.map((p) => [p.clave, p]));
  const profesionalId = new Map<string, string>();
  for (const p of deseado.profesionales) {
    const diasFranco = p.francos.map((d) => DIA_NUM[d]).sort((a, b) => a - b);
    const valores = {
      nombre: p.nombre,
      activo: p.activo,
      diasFranco,
      horariosPropios: p.horarios !== undefined,
    };
    const previo = profesionalPorClave.get(p.clave);
    if (previo) {
      profesionalId.set(p.clave, previo.id);
      const cambio =
        previo.nombre !== valores.nombre ||
        previo.activo !== valores.activo ||
        previo.horariosPropios !== valores.horariosPropios ||
        !iguales(
          [...previo.diasFranco].sort((a, b) => a - b),
          diasFranco,
        );
      if (cambio) {
        await tx
          .update(schema.profesional)
          .set(valores)
          .where(eq(schema.profesional.id, previo.id));
      }
    } else {
      const [nuevo] = await tx
        .insert(schema.profesional)
        .values({ negocioId, clave: p.clave, ...valores })
        .returning({ id: schema.profesional.id });
      profesionalId.set(p.clave, (nuevo as { id: string }).id);
    }
  }
  const clavesProfesional = new Set(deseado.profesionales.map((p) => p.clave));
  for (const previo of [...profesionales].sort((a, b) => cmp(a.clave, b.clave))) {
    if (clavesProfesional.has(previo.clave)) continue;
    const { total, futuros } = await contarTurnos(tx, negocioId, "profesional_id", previo.id);
    if (total === 0) {
      await tx.delete(schema.profesional).where(eq(schema.profesional.id, previo.id));
      continue;
    }
    if (previo.activo) {
      await tx
        .update(schema.profesional)
        .set({ activo: false })
        .where(eq(schema.profesional.id, previo.id));
    }
    desactivados.push({
      entidad: "profesional",
      clave: previo.clave,
      nombre: previo.nombre,
      turnosFuturos: futuros,
    });
  }
  const idsProfesionalesDeseados = [...profesionalId.values()];

  // profesional_servicio (only for professionals present in the proposal)
  if (idsProfesionalesDeseados.length > 0) {
    const enlaces = await tx
      .select()
      .from(schema.profesionalServicio)
      .where(
        and(
          eq(schema.profesionalServicio.negocioId, negocioId),
          inArray(schema.profesionalServicio.profesionalId, idsProfesionalesDeseados),
        ),
      );
    const par = (p: string, s: string) => `${p}|${s}`;
    const deseados = new Map<string, { profesionalId: string; servicioId: string }>();
    for (const p of deseado.profesionales) {
      for (const sc of p.servicios) {
        const pid = profesionalId.get(p.clave) as string;
        const sid = servicioId.get(sc) as string;
        deseados.set(par(pid, sid), { profesionalId: pid, servicioId: sid });
      }
    }
    const existentes = new Set(enlaces.map((e) => par(e.profesionalId, e.servicioId)));
    for (const e of enlaces) {
      if (deseados.has(par(e.profesionalId, e.servicioId))) continue;
      await tx
        .delete(schema.profesionalServicio)
        .where(
          and(
            eq(schema.profesionalServicio.profesionalId, e.profesionalId),
            eq(schema.profesionalServicio.servicioId, e.servicioId),
          ),
        );
    }
    for (const [k, v] of deseados) {
      if (!existentes.has(k)) {
        await tx.insert(schema.profesionalServicio).values({ negocioId, ...v });
      }
    }
  }

  // franja_horaria: negocio's and each present professional's own
  const claveFranja = (profId: string | null, dia: number, desde: string, hasta: string) =>
    `${profId ?? "-"}|${dia}|${desde}|${hasta}`;
  const franjasDeseadas = new Map<
    string,
    { profesionalId: string | null; diaSemana: number; desde: string; hasta: string }
  >();
  const agregar = (profId: string | null, h: HorariosConfig) => {
    for (const dia of DIAS) {
      for (const f of h[dia] ?? []) {
        franjasDeseadas.set(claveFranja(profId, DIA_NUM[dia], f.desde, f.hasta), {
          profesionalId: profId,
          diaSemana: DIA_NUM[dia],
          desde: f.desde,
          hasta: f.hasta,
        });
      }
    }
  };
  agregar(null, deseado.horarios);
  for (const p of deseado.profesionales) {
    if (p.horarios) agregar(profesionalId.get(p.clave) as string, p.horarios);
  }
  const alcance =
    idsProfesionalesDeseados.length > 0
      ? or(
          isNull(schema.franjaHoraria.profesionalId),
          inArray(schema.franjaHoraria.profesionalId, idsProfesionalesDeseados),
        )
      : isNull(schema.franjaHoraria.profesionalId);
  const franjas = await tx
    .select()
    .from(schema.franjaHoraria)
    .where(and(eq(schema.franjaHoraria.negocioId, negocioId), alcance));
  const franjasExistentes = new Set<string>();
  for (const f of franjas) {
    const k = claveFranja(f.profesionalId, f.diaSemana, hhmm(f.desde), hhmm(f.hasta));
    if (franjasDeseadas.has(k) && !franjasExistentes.has(k)) franjasExistentes.add(k);
    else await tx.delete(schema.franjaHoraria).where(eq(schema.franjaHoraria.id, f.id));
  }
  for (const [k, f] of franjasDeseadas) {
    if (!franjasExistentes.has(k)) {
      await tx.insert(schema.franjaHoraria).values({ negocioId, ...f });
    }
  }

  // bloqueo
  const deseados = new Map<string, BloqueoCanon>();
  for (const b of deseado.bloqueos) deseados.set(claveBloqueo(b), b);
  const bloqueos = await leerBloqueos(tx, negocioId, deseado.zonaHoraria);
  const clavePorId = new Map<string, string>();
  for (const [clave, id] of profesionalId) clavePorId.set(id, clave);
  for (const p of profesionales) clavePorId.set(p.id, p.clave);
  const existentes = new Map<string, BloqueoFila>();
  for (const row of bloqueos) {
    const b = canonBloqueo({
      desde: row.desde,
      hasta: row.hasta,
      ...(row.profesionalId !== null
        ? { profesional: clavePorId.get(row.profesionalId) ?? row.profesionalId }
        : {}),
      motivo: row.motivo,
    });
    const k = claveBloqueo(b);
    if (deseados.has(k) && !existentes.has(k)) existentes.set(k, row);
    else await tx.delete(schema.bloqueo).where(eq(schema.bloqueo.id, row.id));
  }
  const zona = deseado.zonaHoraria;
  const instante = (v: string, finDeDia: boolean) =>
    v.includes("T")
      ? sql`(${v}::timestamp at time zone ${zona}::text)`
      : finDeDia
        ? sql`((${v}::date + 1)::timestamp at time zone ${zona}::text)`
        : sql`(${v}::date::timestamp at time zone ${zona}::text)`;
  for (const [k, b] of deseados) {
    const previo = existentes.get(k);
    if (previo) {
      if (previo.motivo !== b.motivo) {
        await tx
          .update(schema.bloqueo)
          .set({ motivo: b.motivo === "" ? null : b.motivo })
          .where(eq(schema.bloqueo.id, previo.id));
      }
      continue;
    }
    const pid = b.profesional !== undefined ? (profesionalId.get(b.profesional) as string) : null;
    await tx.execute(sql`
      insert into bloqueo (negocio_id, profesional_id, inicio, fin, motivo)
      values (${negocioId}, ${pid}, ${instante(b.desde, false)}, ${instante(b.hasta, true)},
              ${b.motivo === "" ? null : b.motivo})`);
  }

  return desactivados;
}

/**
 * Applies a confirmed proposal in ONE transaction (all or nothing):
 *
 * 1. Only an owner of the negocio may apply (`solo_owner`).
 * 2. The proposal is validated with `ConfigNegocioSchema` (`propuesta_invalida`, Spanish messages).
 * 3. A per-negocio advisory lock serializes concurrent applies; if the stored configuration no
 *    longer has `versionEsperada`, nothing is written (`version_desactualizada`).
 * 4. config_turnos, servicio, profesional, profesional_servicio, franja_horaria and bloqueo are
 *    reconciled by `clave`: only rows that differ are written, so ids of untouched rows stay.
 *    A servicio/profesional removed by the proposal is deleted only if no turno references it;
 *    otherwise it is kept with `activo = false` and reported in `desactivados`. Turnos are never
 *    deleted or rewritten.
 */
export async function aplicarConfig(
  db: Db,
  ctx: TenantContext,
  input: PropuestaConfig,
): Promise<ConfigAplicada> {
  validarContexto(ctx);
  try {
    return await withTenant(db, ctx, async (tx) => {
      if (!(await esOwner(tx, ctx.negocioId))) throw new ConfigError("solo_owner", MSG_SOLO_OWNER);
      const propuesta = canonicalizarConfig(parsearPropuesta(input.propuesta));

      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtextextended(${`config:${ctx.negocioId}`}, 0))`,
      );
      const antes = await leerEnTx(tx, ctx.negocioId);
      if (typeof input.versionEsperada !== "string" || versionDe(antes) !== input.versionEsperada) {
        throw new ConfigError(
          "version_desactualizada",
          "La configuración cambió desde que se armó la propuesta. Volvé a proponer los cambios sobre la configuración actual.",
        );
      }

      const desactivados = await escribir(tx, ctx.negocioId, propuesta);
      const despues = await leerEnTx(tx, ctx.negocioId);
      return {
        version: versionDe(despues),
        cambios: diffConfig(antes, propuesta),
        desactivados,
      };
    });
  } catch (error) {
    throw traducirErrorConfig(error);
  }
}
