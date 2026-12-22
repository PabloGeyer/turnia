import {
  type BloqueoConfig,
  type ConfigNegocio,
  DIAS,
  type DiaClave,
  type HorariosConfig,
  infoDe,
  MEDIOS_DE_PAGO,
  NOMBRE_DIA,
  type ProfesionalConfig,
  type SenaNegocioConfig,
  type ServicioConfig,
} from "./schema.js";

export type GrupoCambio =
  | "servicios"
  | "profesionales"
  | "horarios"
  | "sena"
  | "anticipacion"
  | "feriados"
  | "zona"
  | "bloqueos"
  | "info";

export type EntidadCambio =
  | "servicio"
  | "profesional"
  | "horario"
  | "sena"
  | "anticipacion"
  | "feriados"
  | "zonaHoraria"
  | "bloqueo"
  | "info"
  | "datoUtil";

/** Un cambio entre dos configuraciones: forma estructurada para la UI + texto legible. */
export interface Cambio {
  grupo: GrupoCambio;
  tipo: "agregado" | "modificado" | "eliminado";
  entidad: EntidadCambio;
  /** Identidad estable de la entidad (clave; "sena" etc. para las únicas). */
  clave: string;
  campo?: string;
  antes?: unknown;
  despues?: unknown;
  /** Rioplatense, listo para mostrar al comerciante. */
  texto: string;
}

export function formatearPesos(n: number): string {
  return `$${String(Math.trunc(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ".")}`;
}

/** 30 → "30 min", 120 → "2 h", 90 → "1 h 30 min". */
export function formatearMinutos(min: number): string {
  const h = Math.floor(min / 60);
  const m = min % 60;
  if (h === 0) return `${m} min`;
  return m === 0 ? `${h} h` : `${h} h ${m} min`;
}

function formatearDias(n: number): string {
  return n === 1 ? "1 día" : `${n} días`;
}

function formatearSena(tipo: string, valor?: number): string {
  switch (tipo) {
    case "heredar":
      return "la del negocio";
    case "ninguna":
      return "sin seña";
    case "fija":
      return `${formatearPesos(valor ?? 0)} fija`;
    default:
      return `${valor}% del precio`;
  }
}

function formatearFranjas(h: HorariosConfig, dia: DiaClave): string {
  const lista = [...(h[dia] ?? [])].sort((a, b) =>
    a.desde < b.desde ? -1 : a.desde > b.desde ? 1 : 0,
  );
  return lista.length === 0 ? "cerrado" : lista.map((f) => `${f.desde}–${f.hasta}`).join(", ");
}

function formatearHorariosPropios(h: HorariosConfig | undefined): string {
  if (!h) return "usa los del negocio";
  const dias = DIAS.filter((d) => (h[d] ?? []).length > 0).map(
    (d) => `${NOMBRE_DIA[d]} ${formatearFranjas(h, d)}`,
  );
  return dias.length === 0 ? "sin atención" : dias.join("; ");
}

function formatearFrancos(f: readonly string[]): string {
  const dias = DIAS.filter((d) => f.includes(d)).map((d) => NOMBRE_DIA[d]);
  return dias.length === 0 ? "ninguno" : dias.join(", ");
}

function listaServicios(claves: readonly string[], cfg: ConfigNegocio): string {
  if (claves.length === 0) return "ninguno";
  const nombres = new Map(cfg.servicios.map((s) => [s.clave, s.nombre]));
  return claves.map((c) => nombres.get(c) ?? c).join(", ");
}

const mismoConjunto = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && [...a].sort().join("\u0000") === [...b].sort().join("\u0000");

function porClave<T extends { clave: string }>(xs: readonly T[]): Map<string, T> {
  return new Map(xs.map((x) => [x.clave, x]));
}

/** Agrega, modifica y elimina por identidad, en ese orden (las altas y modificaciones siguen el orden de la propuesta). */
function diffColeccion<T extends { clave: string }>(
  actual: readonly T[],
  propuesta: readonly T[],
  alta: (n: T) => Cambio,
  modificado: (a: T, p: T) => Cambio[],
  baja: (a: T) => Cambio,
): Cambio[] {
  const a = porClave(actual);
  const p = porClave(propuesta);
  const agregados = propuesta.filter((x) => !a.has(x.clave)).map(alta);
  const modificados = propuesta.flatMap((x) => {
    const previo = a.get(x.clave);
    return previo ? modificado(previo, x) : [];
  });
  const eliminados = actual.filter((x) => !p.has(x.clave)).map(baja);
  return [...agregados, ...modificados, ...eliminados];
}

function diffServicios(actual: ConfigNegocio, propuesta: ConfigNegocio): Cambio[] {
  const mod = (a: ServicioConfig, p: ServicioConfig): Cambio[] => {
    const out: Cambio[] = [];
    const cambio = (
      campo: string,
      etiqueta: string,
      antes: unknown,
      despues: unknown,
      fa: string,
      fd: string,
    ) =>
      out.push({
        grupo: "servicios",
        tipo: "modificado",
        entidad: "servicio",
        clave: a.clave,
        campo,
        antes,
        despues,
        texto: `Servicio «${a.nombre}»: ${etiqueta} de ${fa} a ${fd}`,
      });
    if (a.nombre !== p.nombre)
      cambio("nombre", "nombre", a.nombre, p.nombre, `«${a.nombre}»`, `«${p.nombre}»`);
    if (a.duracionMin !== p.duracionMin) {
      cambio(
        "duracionMin",
        "duración",
        a.duracionMin,
        p.duracionMin,
        formatearMinutos(a.duracionMin),
        formatearMinutos(p.duracionMin),
      );
    }
    if (a.precio !== p.precio)
      cambio(
        "precio",
        "precio",
        a.precio,
        p.precio,
        formatearPesos(a.precio),
        formatearPesos(p.precio),
      );
    if (a.margenMin !== p.margenMin) {
      cambio(
        "margenMin",
        "margen",
        a.margenMin,
        p.margenMin,
        formatearMinutos(a.margenMin),
        formatearMinutos(p.margenMin),
      );
    }
    if (a.sena.tipo !== p.sena.tipo || a.sena.valor !== p.sena.valor) {
      cambio(
        "sena",
        "seña",
        a.sena,
        p.sena,
        formatearSena(a.sena.tipo, a.sena.valor),
        formatearSena(p.sena.tipo, p.sena.valor),
      );
    }
    if (a.activo !== p.activo) {
      cambio(
        "activo",
        "estado",
        a.activo,
        p.activo,
        a.activo ? "activo" : "inactivo",
        p.activo ? "activo" : "inactivo",
      );
    }
    return out;
  };
  return diffColeccion(
    actual.servicios,
    propuesta.servicios,
    (n) => ({
      grupo: "servicios",
      tipo: "agregado",
      entidad: "servicio",
      clave: n.clave,
      texto: `Se agrega el servicio «${n.nombre}»: ${formatearMinutos(n.duracionMin)}, ${formatearPesos(n.precio)}`,
    }),
    mod,
    (a) => ({
      grupo: "servicios",
      tipo: "eliminado",
      entidad: "servicio",
      clave: a.clave,
      texto: `Se elimina el servicio «${a.nombre}»`,
    }),
  );
}

function diffProfesionales(actual: ConfigNegocio, propuesta: ConfigNegocio): Cambio[] {
  const mod = (a: ProfesionalConfig, p: ProfesionalConfig): Cambio[] => {
    const out: Cambio[] = [];
    const cambio = (
      campo: string,
      etiqueta: string,
      antes: unknown,
      despues: unknown,
      fa: string,
      fd: string,
    ) =>
      out.push({
        grupo: "profesionales",
        tipo: "modificado",
        entidad: "profesional",
        clave: a.clave,
        campo,
        antes,
        despues,
        texto: `Profesional «${a.nombre}»: ${etiqueta} de ${fa} a ${fd}`,
      });
    if (a.nombre !== p.nombre)
      cambio("nombre", "nombre", a.nombre, p.nombre, `«${a.nombre}»`, `«${p.nombre}»`);
    if (!mismoConjunto(a.servicios, p.servicios)) {
      cambio(
        "servicios",
        "servicios",
        a.servicios,
        p.servicios,
        listaServicios(a.servicios, actual),
        listaServicios(p.servicios, propuesta),
      );
    }
    if (!mismoConjunto(a.francos, p.francos)) {
      cambio(
        "francos",
        "francos",
        a.francos,
        p.francos,
        formatearFrancos(a.francos),
        formatearFrancos(p.francos),
      );
    }
    const ha = formatearHorariosPropios(a.horarios);
    const hp = formatearHorariosPropios(p.horarios);
    if (ha !== hp)
      cambio("horarios", "horarios propios", a.horarios ?? null, p.horarios ?? null, ha, hp);
    if (a.activo !== p.activo) {
      cambio(
        "activo",
        "estado",
        a.activo,
        p.activo,
        a.activo ? "activo" : "inactivo",
        p.activo ? "activo" : "inactivo",
      );
    }
    return out;
  };
  return diffColeccion(
    actual.profesionales,
    propuesta.profesionales,
    (n) => ({
      grupo: "profesionales",
      tipo: "agregado",
      entidad: "profesional",
      clave: n.clave,
      texto: `Se agrega el profesional «${n.nombre}» (hace: ${listaServicios(n.servicios, propuesta)})`,
    }),
    mod,
    (a) => ({
      grupo: "profesionales",
      tipo: "eliminado",
      entidad: "profesional",
      clave: a.clave,
      texto: `Se elimina el profesional «${a.nombre}»`,
    }),
  );
}

function diffHorarios(actual: ConfigNegocio, propuesta: ConfigNegocio): Cambio[] {
  const out: Cambio[] = [];
  for (const dia of DIAS) {
    const a = formatearFranjas(actual.horarios, dia);
    const p = formatearFranjas(propuesta.horarios, dia);
    if (a !== p) {
      out.push({
        grupo: "horarios",
        tipo: "modificado",
        entidad: "horario",
        clave: dia,
        campo: "franjas",
        antes: a,
        despues: p,
        texto: `Horario del negocio, ${NOMBRE_DIA[dia]}: de ${a} a ${p}`,
      });
    }
  }
  return out;
}

function diffSena(a: SenaNegocioConfig, p: SenaNegocioConfig): Cambio[] {
  const out: Cambio[] = [];
  if (a.tipo !== p.tipo || a.valor !== p.valor) {
    out.push({
      grupo: "sena",
      tipo: "modificado",
      entidad: "sena",
      clave: "sena",
      campo: "sena",
      antes: { tipo: a.tipo, valor: a.valor },
      despues: { tipo: p.tipo, valor: p.valor },
      texto: `Seña: de ${formatearSena(a.tipo, a.valor)} a ${formatearSena(p.tipo, p.valor)}`,
    });
  }
  if (a.reembolsableHastaHoras !== p.reembolsableHastaHoras) {
    out.push({
      grupo: "sena",
      tipo: "modificado",
      entidad: "sena",
      clave: "sena",
      campo: "reembolsableHastaHoras",
      antes: a.reembolsableHastaHoras,
      despues: p.reembolsableHastaHoras,
      texto: `Seña, horas de reembolso: de ${a.reembolsableHastaHoras} h a ${p.reembolsableHastaHoras} h`,
    });
  }
  return out;
}

function diffAnticipacion(a: ConfigNegocio, p: ConfigNegocio): Cambio[] {
  const out: Cambio[] = [];
  if (a.anticipacion.minMinutos !== p.anticipacion.minMinutos) {
    out.push({
      grupo: "anticipacion",
      tipo: "modificado",
      entidad: "anticipacion",
      clave: "anticipacion",
      campo: "minMinutos",
      antes: a.anticipacion.minMinutos,
      despues: p.anticipacion.minMinutos,
      texto: `Anticipación mínima: de ${formatearMinutos(a.anticipacion.minMinutos)} a ${formatearMinutos(p.anticipacion.minMinutos)}`,
    });
  }
  if (a.anticipacion.maxDias !== p.anticipacion.maxDias) {
    out.push({
      grupo: "anticipacion",
      tipo: "modificado",
      entidad: "anticipacion",
      clave: "anticipacion",
      campo: "maxDias",
      antes: a.anticipacion.maxDias,
      despues: p.anticipacion.maxDias,
      texto: `Anticipación máxima: de ${formatearDias(a.anticipacion.maxDias)} a ${formatearDias(p.anticipacion.maxDias)}`,
    });
  }
  return out;
}

function etiquetaBloqueo(b: BloqueoConfig): string {
  const f = (s: string) => s.replace("T", " ");
  const rango = b.desde === b.hasta ? `del ${f(b.desde)}` : `del ${f(b.desde)} al ${f(b.hasta)}`;
  const quien = b.profesional ? ` de «${b.profesional}»` : "";
  const motivo = b.motivo ? ` (${b.motivo})` : "";
  return `${rango}${quien}${motivo}`;
}

function claveBloqueo(b: BloqueoConfig): string {
  return `${b.profesional ?? "negocio"}|${b.desde}|${b.hasta}`;
}

function diffBloqueos(actual: ConfigNegocio, propuesta: ConfigNegocio): Cambio[] {
  const conClave = (xs: readonly BloqueoConfig[]) =>
    xs.map((b) => ({ ...b, clave: claveBloqueo(b) }));
  return diffColeccion(
    conClave(actual.bloqueos),
    conClave(propuesta.bloqueos),
    (n) => ({
      grupo: "bloqueos",
      tipo: "agregado",
      entidad: "bloqueo",
      clave: n.clave,
      texto: `Se agrega el bloqueo ${etiquetaBloqueo(n)}`,
    }),
    (a, p) =>
      a.motivo === p.motivo
        ? []
        : [
            {
              grupo: "bloqueos",
              tipo: "modificado",
              entidad: "bloqueo",
              clave: a.clave,
              campo: "motivo",
              antes: a.motivo,
              despues: p.motivo,
              texto: `Bloqueo ${etiquetaBloqueo({ ...a, motivo: "" })}: motivo de «${a.motivo}» a «${p.motivo}»`,
            },
          ],
    (a) => ({
      grupo: "bloqueos",
      tipo: "eliminado",
      entidad: "bloqueo",
      clave: a.clave,
      texto: `Se elimina el bloqueo ${etiquetaBloqueo(a)}`,
    }),
  );
}

const ETIQUETA_MEDIO: Record<string, string> = {
  efectivo: "efectivo",
  debito: "tarjeta de débito",
  credito: "tarjeta de crédito",
  transferencia: "transferencia",
  mercadopago: "Mercado Pago",
};

/** Medios en el orden de la lista cerrada (el orden de carga no importa); «otro» muestra su texto. */
function formatearMedios(medios: readonly string[], otro: string | undefined): string {
  const ordenados = MEDIOS_DE_PAGO.filter((m) => medios.includes(m)).map((m) =>
    m === "otro" ? (otro ?? "otro") : (ETIQUETA_MEDIO[m] ?? m),
  );
  return ordenados.length === 0 ? "ninguno" : ordenados.join(", ");
}

function diffTextoInfo(
  campo: "direccion" | "comoLlegar",
  etiqueta: string,
  a: string | undefined,
  p: string | undefined,
): Cambio[] {
  if (a === p) return [];
  const base = {
    grupo: "info",
    entidad: "info",
    clave: campo,
    campo,
    antes: a,
    despues: p,
  } as const;
  if (a === undefined) {
    return [{ ...base, tipo: "agregado", texto: `${etiqueta}: se carga «${p}»` }];
  }
  if (p === undefined) {
    return [{ ...base, tipo: "eliminado", texto: `${etiqueta}: se quita «${a}»` }];
  }
  return [{ ...base, tipo: "modificado", texto: `${etiqueta}: de «${a}» a «${p}»` }];
}

function diffInfo(actual: ConfigNegocio, propuesta: ConfigNegocio): Cambio[] {
  const a = infoDe(actual);
  const p = infoDe(propuesta);
  const out: Cambio[] = [
    ...diffTextoInfo("direccion", "Dirección", a.direccion, p.direccion),
    ...diffTextoInfo("comoLlegar", "Cómo llegar", a.comoLlegar, p.comoLlegar),
  ];
  const ma = formatearMedios(a.mediosDePago, a.otroMedioDePago);
  const mp = formatearMedios(p.mediosDePago, p.otroMedioDePago);
  if (ma !== mp) {
    out.push({
      grupo: "info",
      tipo: "modificado",
      entidad: "info",
      clave: "mediosDePago",
      campo: "mediosDePago",
      antes: ma,
      despues: mp,
      texto: `Medios de pago: de ${ma} a ${mp}`,
    });
  }
  const conClave = (xs: readonly { pregunta: string; respuesta: string }[]) =>
    xs.map((d) => ({ ...d, clave: d.pregunta }));
  out.push(
    ...diffColeccion(
      conClave(a.datosUtiles),
      conClave(p.datosUtiles),
      (n) => ({
        grupo: "info",
        tipo: "agregado",
        entidad: "datoUtil",
        clave: n.clave,
        texto: `Se agrega el dato útil «${n.pregunta}»`,
      }),
      (x, y) =>
        x.respuesta === y.respuesta
          ? []
          : [
              {
                grupo: "info",
                tipo: "modificado",
                entidad: "datoUtil",
                clave: x.clave,
                campo: "respuesta",
                antes: x.respuesta,
                despues: y.respuesta,
                texto: `Dato útil «${x.pregunta}»: respuesta de «${x.respuesta}» a «${y.respuesta}»`,
              },
            ],
      (x) => ({
        grupo: "info",
        tipo: "eliminado",
        entidad: "datoUtil",
        clave: x.clave,
        texto: `Se elimina el dato útil «${x.pregunta}»`,
      }),
    ),
  );
  return out;
}

/**
 * Cambios entre la config actual y la propuesta, en orden estable: servicios, profesionales,
 * horarios, seña, anticipación, feriados, zona horaria, bloqueos e info del negocio; dentro de cada colección,
 * agregados → modificados → eliminados. Identidad por `clave`. Sin cambios → `[]`.
 */
export function diffConfig(actual: ConfigNegocio, propuesta: ConfigNegocio): Cambio[] {
  const feriados: Cambio[] =
    actual.atiendeFeriados === propuesta.atiendeFeriados
      ? []
      : [
          {
            grupo: "feriados",
            tipo: "modificado",
            entidad: "feriados",
            clave: "feriados",
            campo: "atiendeFeriados",
            antes: actual.atiendeFeriados,
            despues: propuesta.atiendeFeriados,
            texto: `Feriados: ahora ${propuesta.atiendeFeriados ? "se atiende" : "no se atiende"}`,
          },
        ];
  const zona: Cambio[] =
    actual.zonaHoraria === propuesta.zonaHoraria
      ? []
      : [
          {
            grupo: "zona",
            tipo: "modificado",
            entidad: "zonaHoraria",
            clave: "zonaHoraria",
            campo: "zonaHoraria",
            antes: actual.zonaHoraria,
            despues: propuesta.zonaHoraria,
            texto: `Zona horaria: de ${actual.zonaHoraria} a ${propuesta.zonaHoraria}`,
          },
        ];
  return [
    ...diffServicios(actual, propuesta),
    ...diffProfesionales(actual, propuesta),
    ...diffHorarios(actual, propuesta),
    ...diffSena(actual.sena, propuesta.sena),
    ...diffAnticipacion(actual, propuesta),
    ...feriados,
    ...zona,
    ...diffBloqueos(actual, propuesta),
    ...diffInfo(actual, propuesta),
  ];
}
