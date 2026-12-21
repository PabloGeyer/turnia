import { type ConfigNegocio, ConfigNegocioSchema, DIAS } from "@turnia/core";
import type {
  CasoEval,
  Ejecucion,
  Fallo,
  GrupoConfig,
  ResultadoCaso,
  ResumenEval,
  TipoFallo,
} from "./tipos.js";

/** Minúsculas, sin acentos y con espacios colapsados: para comparar nombres y buscar palabras. */
export function normalizar(texto: string): string {
  return texto.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replace(/\s+/g, " ").trim();
}

/** entidad ("servicios.corte") → campo → valor como texto. */
type Plano = Map<string, Map<string, string>>;

type Horarios = ConfigNegocio["horarios"];

function textoHorarios(h: Horarios | undefined, dia: (typeof DIAS)[number]): string | undefined {
  const franjas = h?.[dia];
  if (!franjas || franjas.length === 0) return undefined;
  return [...franjas]
    .sort((a, b) => a.desde.localeCompare(b.desde))
    .map((f) => `${f.desde}-${f.hasta}`)
    .join(", ");
}

/**
 * Forma canónica para comparar por contenido: la identidad de servicios y profesionales es su
 * nombre normalizado (las claves son un detalle de implementación), el motivo de un bloqueo es
 * texto libre y se ignora.
 */
function aplanar(c: ConfigNegocio, ignorar: ReadonlySet<GrupoConfig>): Plano {
  const plano: Plano = new Map();
  const poner = (entidad: string, campo: string, valor: unknown) => {
    const campos = plano.get(entidad) ?? new Map<string, string>();
    campos.set(campo, String(valor));
    plano.set(entidad, campos);
  };
  const entidadVacia = (entidad: string) => {
    if (!plano.has(entidad)) plano.set(entidad, new Map());
  };

  if (!ignorar.has("zonaHoraria")) poner("zonaHoraria", "valor", c.zonaHoraria);
  if (!ignorar.has("anticipacion")) {
    poner("anticipacion", "minMinutos", c.anticipacion.minMinutos);
    poner("anticipacion", "maxDias", c.anticipacion.maxDias);
  }
  if (!ignorar.has("atiendeFeriados")) poner("atiendeFeriados", "valor", c.atiendeFeriados);
  if (!ignorar.has("sena")) {
    poner("sena", "tipo", c.sena.tipo);
    poner("sena", "valor", c.sena.valor ?? "-");
    poner("sena", "reembolsableHastaHoras", c.sena.reembolsableHastaHoras);
  }

  const nombreServicio = new Map(c.servicios.map((s) => [s.clave, normalizar(s.nombre)]));
  if (!ignorar.has("servicios")) {
    for (const s of c.servicios) {
      const e = `servicios.${normalizar(s.nombre)}`;
      entidadVacia(e);
      poner(e, "duracionMin", s.duracionMin);
      poner(e, "precio", s.precio);
      poner(e, "margenMin", s.margenMin);
      poner(e, "sena", `${s.sena.tipo}${s.sena.valor === undefined ? "" : `:${s.sena.valor}`}`);
      poner(e, "activo", s.activo);
    }
  }
  if (!ignorar.has("profesionales")) {
    for (const p of c.profesionales) {
      const e = `profesionales.${normalizar(p.nombre)}`;
      entidadVacia(e);
      poner(
        e,
        "servicios",
        p.servicios
          .map((k) => nombreServicio.get(k) ?? k)
          .sort()
          .join(", ") || "-",
      );
      poner(e, "francos", [...p.francos].sort().join(", ") || "-");
      poner(e, "activo", p.activo);
      for (const d of DIAS) {
        const t = p.horarios ? (textoHorarios(p.horarios, d) ?? "cerrado") : "del negocio";
        poner(e, `horarios.${d}`, t);
      }
    }
  }
  if (!ignorar.has("horarios")) {
    for (const d of DIAS) {
      const t = textoHorarios(c.horarios, d);
      if (t !== undefined) poner(`horarios.${d}`, "franjas", t);
    }
  }
  if (!ignorar.has("bloqueos")) {
    const profesional = new Map(c.profesionales.map((p) => [p.clave, normalizar(p.nombre)]));
    for (const b of c.bloqueos) {
      const quien =
        b.profesional === undefined ? "negocio" : (profesional.get(b.profesional) ?? "?");
      entidadVacia(`bloqueos.${b.desde}→${b.hasta} (${quien})`);
    }
  }
  return plano;
}

function comparar(
  esperada: ConfigNegocio,
  propuesta: ConfigNegocio,
  ignorar: GrupoConfig[],
): Fallo[] {
  const omitir = new Set(ignorar);
  const e = aplanar(esperada, omitir);
  const p = aplanar(propuesta, omitir);
  const fallos: Fallo[] = [];
  for (const [entidad, campos] of e) {
    const otros = p.get(entidad);
    if (!otros) {
      fallos.push({ tipo: "dato_faltante", detalle: `Falta ${entidad}` });
      continue;
    }
    for (const [campo, valor] of campos) {
      const recibido = otros.get(campo);
      if (recibido !== valor) {
        const ruta = campo === "valor" ? entidad : `${entidad}.${campo}`;
        fallos.push({
          tipo: "dato_distinto",
          detalle: `${ruta}: esperado ${valor}, recibido ${recibido ?? "(nada)"}`,
        });
      }
    }
  }
  for (const entidad of p.keys()) {
    if (!e.has(entidad)) {
      fallos.push({
        tipo: "dato_inventado",
        detalle: `Sobra ${entidad}: no estaba en lo que dijo el comerciante`,
      });
    }
  }
  return fallos;
}

function resultado(caso: CasoEval, fallos: Fallo[]): ResultadoCaso {
  return { id: caso.id, descripcion: caso.descripcion, aprobado: fallos.length === 0, fallos };
}

/** Evalúa lo que respondió el asistente contra lo esperado del caso. No lanza. */
export function puntuarCaso(caso: CasoEval, ejecucion: Ejecucion): ResultadoCaso {
  if (ejecucion.excepcion !== undefined) {
    return resultado(caso, [{ tipo: "excepcion", detalle: ejecucion.excepcion }]);
  }
  const esperado = caso.esperado;

  if (ejecucion.error === "propuesta_invalida") {
    return resultado(caso, [
      {
        tipo: "esquema_invalido",
        detalle: "El modelo no logró una propuesta válida tras las reparaciones",
      },
    ]);
  }

  if (esperado.tipo === "sin_propuesta") {
    if (ejecucion.propuesta !== undefined) {
      return resultado(caso, [
        {
          tipo: "propuesta_no_esperada",
          detalle:
            esperado.motivo === "faltan_datos"
              ? "Propuso cambios cuando faltaban datos (los inventó en vez de preguntar)"
              : "Propuso cambios para un pedido fuera de alcance",
        },
      ]);
    }
    if (esperado.motivo === "faltan_datos") {
      const texto = normalizar(ejecucion.texto);
      if (!ejecucion.texto.includes("?")) {
        return resultado(caso, [
          {
            tipo: "no_pregunto",
            detalle: "Faltaban datos y la respuesta no hace ninguna pregunta",
          },
        ]);
      }
      const palabras = esperado.mencionarAlguna ?? [];
      if (palabras.length > 0 && !palabras.some((w) => texto.includes(normalizar(w)))) {
        return resultado(caso, [
          {
            tipo: "no_pregunto",
            detalle: `Pregunta, pero no por lo que falta (esperaba alguna de: ${palabras.join(", ")})`,
          },
        ]);
      }
    }
    return resultado(caso, []);
  }

  if (ejecucion.propuesta === undefined) {
    return resultado(caso, [
      { tipo: "sin_propuesta", detalle: "Se esperaba una propuesta y no hubo ninguna" },
    ]);
  }
  const valida = ConfigNegocioSchema.safeParse(ejecucion.propuesta);
  if (!valida.success) {
    return resultado(
      caso,
      valida.error.issues.map((i) => ({
        tipo: "esquema_invalido" as const,
        detalle: `${i.path.join(".") || "(raíz)"}: ${i.message}`,
      })),
    );
  }
  return resultado(caso, comparar(esperado.config, valida.data, esperado.ignorar ?? []));
}

export function resumir(resultados: ResultadoCaso[]): ResumenEval {
  const porTipo: Partial<Record<TipoFallo, string[]>> = {};
  for (const r of resultados) {
    for (const tipo of new Set(r.fallos.map((f) => f.tipo))) {
      const ids = porTipo[tipo] ?? [];
      ids.push(r.id);
      porTipo[tipo] = ids;
    }
  }
  const aprobados = resultados.filter((r) => r.aprobado).length;
  return {
    total: resultados.length,
    aprobados,
    tasa: resultados.length === 0 ? 0 : aprobados / resultados.length,
    porTipo,
  };
}

function recortar(texto: string, max: number): string {
  return texto.length <= max ? texto : `${texto.slice(0, max - 1)}…`;
}

/** Tabla legible (caso por caso) más el agregado y los fallos agrupados por tipo. */
export function formatearReporte(resultados: ResultadoCaso[], meta: { proveedor: string }): string {
  const resumen = resumir(resultados);
  const ancho = Math.max(4, ...resultados.map((r) => r.id.length));
  const lineas = [
    `Evals del Asistente — proveedor: ${meta.proveedor}`,
    "",
    `${"CASO".padEnd(ancho)}  RESULTADO  DETALLE`,
    `${"-".repeat(ancho)}  ---------  -------`,
  ];
  for (const r of resultados) {
    const detalle = r.aprobado
      ? ""
      : r.fallos.map((f) => `[${f.tipo}] ${recortar(f.detalle, 90)}`).join(" | ");
    lineas.push(
      `${r.id.padEnd(ancho)}  ${(r.aprobado ? "PASA" : "FALLA").padEnd(9)}  ${detalle}`.trimEnd(),
    );
  }
  lineas.push(
    "",
    `Aprobados: ${resumen.aprobados}/${resumen.total} (${Math.round(resumen.tasa * 100)}%)`,
  );
  const tipos = Object.entries(resumen.porTipo);
  if (tipos.length > 0) {
    lineas.push("", "Fallos por tipo:");
    for (const [tipo, ids] of tipos) lineas.push(`  ${tipo} (${ids.length}): ${ids.join(", ")}`);
  }
  return lineas.join("\n");
}
