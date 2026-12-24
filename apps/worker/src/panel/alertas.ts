import { resumenSemanal } from "@turnia/ai";
import {
  type DiaSemana,
  debeEnviarResumenDiario,
  debeEnviarResumenSemanal,
  limitesDelDia,
  metricasSemanales,
  momentoLocal,
  type PagoPanel,
  periodoSemanal,
  rangoDatosSemanales,
  type TurnoPanel,
} from "@turnia/core";
import {
  asegurarUsuarioBot,
  type CancelacionParaAlertar,
  leerAlertasDelNegocio,
  leerConfig,
  leerDatosMetricas,
  leerResumenDelDia,
  listarCancelacionesParaAlertar,
  listarNegociosParaResumenes,
  listarSenasParaAlertar,
  notificacionEnviada,
  type SenaParaAlertar,
  schema,
} from "@turnia/db";
import { eq } from "drizzle-orm";
import { CONFIG_PANEL_POR_DEFECTO } from "../config.js";
import { conPlazo, type DepsWhatsapp, type IncidenteDeNegocio } from "../whatsapp/deps.js";
import { aLocalIso, diaYHora, pesos } from "../whatsapp/tiempo.js";
import { enviarAlDuenoUnaVez, linea, type ResultadoDueno } from "./dueno.js";
import { codigoDeError } from "./errores.js";

/*
 * Alertas al dueño (Fase 6 · S3, S6, S7). Cada una sale SOLO si está encendida y el celular del dueño está verificado (lo filtran
 * las consultas de la base y se vuelve a comprobar acá), y una sola vez (`notificacion_enviada`, reclamada antes de enviar).
 *  - «En el momento» (seña recibida, turno cancelado): un barrido corto sobre lo ocurrido en la última hora. Ve CUALQUIER origen
 *    (panel, bot, botón «Cancelar» del recordatorio, pagos) porque lee la base, no depende de que quien lo hizo avise.
 *  - «Algo anda mal»: lo disparan los puntos donde el worker se entera (envío de WhatsApp rechazado, Mercado Pago sin cuenta o sin
 *    poder renovar el token, reembolso agotado tras 5 intentos); un aviso por incidente y por día.
 *  - Resumen diario / semanal: un barrido cada pocos minutos decide, con la zona y la hora del negocio, si toca.
 */

const MAX_LINEAS_DIARIO = 25;

const textoParametro = (texto: string) => texto.replace(/\s*\n\s*/g, " · ");

export type ResultadoAlerta = ResultadoDueno["estado"] | "no_aplica" | "vacio";

const aResultado = (r: ResultadoDueno): ResultadoAlerta => r.estado;

// ---------------------------------------------------------------------------
// En el momento
// ---------------------------------------------------------------------------

/** Qué pasó con la seña de un turno cancelado, en una frase (el dueño ve de entrada si hay plata que devolver). */
export function frasePorSena(p: CancelacionParaAlertar["pago"]): string {
  if (p === null || p.estado === "pendiente" || p.estado === "rechazado") return "No había seña.";
  const monto = pesos(p.monto);
  switch (p.estado) {
    case "aprobado":
      return `La seña de ${monto} se queda en el negocio (cancelación fuera del plazo de reembolso).`;
    case "reembolso_pendiente":
      return `Se está devolviendo la seña de ${monto}.`;
    case "reembolsado":
      return `Ya se devolvió la seña de ${monto}.`;
    case "reembolso_fallido":
      return p.reembolsoIntentos >= 5
        ? `No se pudo devolver la seña de ${monto}: hay que devolverla a mano desde Mercado Pago.`
        : `Se está reintentando devolver la seña de ${monto}.`;
  }
}

export function textoCancelacion(c: CancelacionParaAlertar, ahora: Date): string {
  const quien = c.canceladoPor === "cliente" ? "el cliente" : "el negocio";
  return `❌ Turno cancelado por ${quien}: ${linea(c.clienteNombre)}, ${linea(c.servicioNombre)}, ${diaYHora(c.inicio, ahora, c.zonaHoraria)}. ${frasePorSena(c.pago)}`;
}

export function textoSena(s: SenaParaAlertar, ahora: Date): string {
  return `💰 Seña recibida: ${pesos(s.monto)} de ${linea(s.clienteNombre)} por ${linea(s.servicioNombre)}, ${diaYHora(s.inicio, ahora, s.zonaHoraria)}.`;
}

/**
 * Una pasada de las alertas en el momento: lo cancelado y las señas aprobadas en la última hora (`ventanaEventosMs`: lo más viejo
 * ya no se avisa, llegaría tarde) que todavía no se avisaron. Lo repite sin riesgo cualquier cantidad de workers.
 */
export async function barrerAlertasInmediatas(
  deps: DepsWhatsapp,
): Promise<{ canceladas: number; senas: number; errores: number }> {
  const ahora = deps.ahora();
  const ventana = deps.panel?.ventanaEventosMs ?? CONFIG_PANEL_POR_DEFECTO.ventanaEventosMs;
  const desde = new Date(ahora.getTime() - ventana);
  const hecho = { canceladas: 0, senas: 0, errores: 0 };
  const cancelaciones = await listarCancelacionesParaAlertar(deps.db, { desde, limite: 100 });
  for (const c of cancelaciones) {
    try {
      const texto = textoCancelacion(c, ahora);
      const r = await enviarAlDuenoUnaVez(deps, {
        negocioId: c.negocioId,
        tipo: "turno_cancelado",
        clave: c.turnoId,
        celular: c.celular,
        texto,
        plantilla: { nombre: deps.plantillas.alertaCancelado, parametros: [textoParametro(texto)] },
      });
      if (r.estado === "enviado") hecho.canceladas++;
    } catch (error) {
      hecho.errores++;
      deps.log("panel.alerta_error", { tipo: "turno_cancelado", codigo: codigoDeError(error) });
    }
  }
  const senas = await listarSenasParaAlertar(deps.db, { desde, limite: 100 });
  for (const s of senas) {
    try {
      const texto = textoSena(s, ahora);
      const r = await enviarAlDuenoUnaVez(deps, {
        negocioId: s.negocioId,
        tipo: "sena_recibida",
        clave: s.pagoId,
        celular: s.celular,
        texto,
        plantilla: { nombre: deps.plantillas.alertaSena, parametros: [textoParametro(texto)] },
      });
      if (r.estado === "enviado") hecho.senas++;
    } catch (error) {
      hecho.errores++;
      deps.log("panel.alerta_error", { tipo: "sena_recibida", codigo: codigoDeError(error) });
    }
  }
  return hecho;
}

// ---------------------------------------------------------------------------
// Algo anda mal
// ---------------------------------------------------------------------------

const TEXTO_INCIDENTE: Record<IncidenteDeNegocio["motivo"], string> = {
  whatsapp_desconectado:
    "⚠️ Tu WhatsApp parece desconectado: no podemos mandar mensajes a tus clientes. Reconectalo desde el panel.",
  mp_desconectado:
    "⚠️ Mercado Pago no está conectado: no se pueden cobrar ni devolver señas. Conectalo desde el panel.",
  mp_token:
    "⚠️ No pudimos renovar el acceso a Mercado Pago, así que no se pueden cobrar ni devolver señas. Volvé a conectar tu cuenta desde el panel.",
  reembolso_agotado:
    "⚠️ No pudimos devolver una seña después de varios intentos. Revisalo en el panel y devolvela a mano desde Mercado Pago.",
};

/** «Algo anda mal» (S7): un solo aviso por incidente (con `referencia`) o por día y motivo (sin ella). */
export async function alertarAlgoAndaMal(
  deps: DepsWhatsapp,
  p: IncidenteDeNegocio,
): Promise<ResultadoAlerta> {
  const al = await leerAlertasDelNegocio(deps.db, p.negocioId);
  if (!al?.celularVerificado || al.celular === null || !al.preferencias.algoAndaMal) {
    return "no_aplica";
  }
  const dia = momentoLocal(deps.ahora(), al.zonaHoraria).fecha;
  const texto = TEXTO_INCIDENTE[p.motivo];
  const r = await enviarAlDuenoUnaVez(deps, {
    negocioId: p.negocioId,
    tipo: "algo_anda_mal",
    clave: p.referencia ? `${p.motivo}:${p.referencia}` : `${p.motivo}:${dia}`,
    celular: al.celular,
    texto,
    plantilla: { nombre: deps.plantillas.alertaAlgoMal, parametros: [texto] },
  });
  return aResultado(r);
}

// ---------------------------------------------------------------------------
// Resumen diario y semanal
// ---------------------------------------------------------------------------

export async function textoResumenDiario(
  deps: DepsWhatsapp,
  n: { negocioId: string; zonaHoraria: string },
  fecha: string,
): Promise<string | null> {
  const { desde, hasta } = limitesDelDia(fecha, n.zonaHoraria);
  const r = await leerResumenDelDia(deps.db, { negocioId: n.negocioId, desde, hasta });
  if (!r || (r.turnos.length === 0 && r.pendientesSena === 0)) return null;
  const lineas = r.turnos.map((t) => {
    const hora = aLocalIso(t.inicio, n.zonaHoraria).split("T")[1] ?? "";
    return `${hora} ${linea(t.clienteNombre, 30)} · ${linea(t.servicioNombre, 30)} (${linea(t.profesionalNombre, 20)})${t.confirmado ? " ✅ confirmó" : ""}`;
  });
  const visibles = lineas.slice(0, MAX_LINEAS_DIARIO);
  const resto = lineas.length - visibles.length;
  return [
    `📅 Turnos de hoy en ${linea(r.negocioNombre)} (${r.turnos.length}${r.hayMas ? "+" : ""}):`,
    ...visibles,
    ...(resto > 0 || r.hayMas ? [`…y más: están todos en el panel.`] : []),
    ...(r.pendientesSena > 0 ? [`Esperando la seña: ${r.pendientesSena}.`] : []),
  ].join("\n");
}

const DIA_SEMANA_CORE = (n: number): DiaSemana => n as DiaSemana;
const hhmm = (h: string) => h.slice(0, 5);

/** Resumen semanal: números del código (core) + redacción y recomendación de la IA, o la plantilla sin IA (`packages/ai`). */
export async function textoResumenSemanal(
  deps: DepsWhatsapp,
  n: { negocioId: string; zonaHoraria: string },
): Promise<string> {
  const ahora = deps.ahora();
  const usuarioId = await asegurarUsuarioBot(deps.db, n.negocioId);
  const ctx = { usuarioId, negocioId: n.negocioId };
  const zona = n.zonaHoraria;
  const rango = rangoDatosSemanales(ahora, zona);
  const [datos, { config }, negocio] = await Promise.all([
    leerDatosMetricas(deps.dbApp, ctx, rango),
    leerConfig(deps.dbApp, ctx),
    deps.db
      .select({ nombre: schema.negocio.nombre })
      .from(schema.negocio)
      .where(eq(schema.negocio.id, n.negocioId)),
  ]);
  const franjas = (profesionalId: string | null) =>
    datos.franjas
      .filter((f) => f.profesionalId === profesionalId)
      .map((f) => ({
        dia: DIA_SEMANA_CORE(f.diaSemana),
        desde: hhmm(f.desde),
        hasta: hhmm(f.hasta),
      }));
  const turnos: TurnoPanel[] = datos.turnos.map((t) => ({
    id: t.id,
    estado: t.estado,
    inicio: t.inicio,
    fin: t.fin,
    precio: t.precio,
    clienteId: t.clienteId ?? "",
    profesionalId: t.profesionalId,
  }));
  const pagos: PagoPanel[] = datos.pagos.map((p) => ({
    turnoId: p.turnoId,
    monto: p.monto,
    estado: p.estado as PagoPanel["estado"],
  }));
  const periodo = periodoSemanal(ahora, zona);
  const metricas = metricasSemanales({
    turnos,
    pagos,
    periodo,
    zonaHoraria: zona,
    ahora,
    franjas: franjas(null),
    profesionales: datos.profesionales
      .filter((p) => p.activo)
      .map((p) => ({
        id: p.id,
        servicioIds: [],
        diasFranco: p.diasFranco.map(DIA_SEMANA_CORE),
        ...(p.horariosPropios ? { franjas: franjas(p.id) } : {}),
      })),
    bloqueos: datos.bloqueos.map((b) => ({
      ...(b.profesionalId ? { profesionalId: b.profesionalId } : {}),
      inicio: b.inicio,
      fin: b.fin,
    })),
    feriados: datos.feriados.map((f) => f.fecha),
    atiendeFeriados: datos.config?.atiendeFeriados ?? false,
    primerTurnoPorCliente: new Map(
      datos.clientesPrimerTurno.map((c) => [c.clienteId, c.primerInicio]),
    ),
  });
  const sena = config.sena;
  const entrada = {
    negocio: { nombre: negocio[0]?.nombre ?? "tu negocio" },
    periodo: { desde: periodo.desde, hasta: periodo.hasta },
    metricas,
    config: {
      sena: {
        activa: sena.tipo !== "ninguna",
        ...(sena.tipo === "fija" && sena.valor !== undefined ? { monto: sena.valor } : {}),
        ...(sena.tipo === "porcentaje" && sena.valor !== undefined
          ? { porcentaje: sena.valor }
          : {}),
      },
    },
  };
  const plazo = deps.plazoIaMs;
  try {
    const r = await conPlazo(plazo, undefined, (signal) =>
      resumenSemanal({ ...entrada, llm: deps.llm, signal }),
    );
    return r.texto;
  } catch {
    // El modelo no contestó a tiempo o se cayó: la plantilla armada por código (solo con los números).
    deps.log("panel.resumen_semanal_sin_ia");
    return (await resumenSemanal({ ...entrada })).texto;
  }
}

/** Una pasada de los resúmenes: a cada negocio con celular verificado le toca el diario y/o el semanal a su hora local. */
export async function barrerResumenes(
  deps: DepsWhatsapp,
): Promise<{ diarios: number; semanales: number; errores: number }> {
  const ahora = deps.ahora();
  const hecho = { diarios: 0, semanales: 0, errores: 0 };
  let despuesDe: string | undefined;
  for (let pagina = 0; pagina < 20; pagina++) {
    const negocios = await listarNegociosParaResumenes(deps.db, {
      limite: 200,
      ...(despuesDe ? { despuesDe } : {}),
    });
    for (const n of negocios) {
      if (!n.celularVerificado || n.celular === null) continue;
      const celular = n.celular;
      const prefs = n.preferencias;
      try {
        if (prefs.resumenDiario) {
          const d = debeEnviarResumenDiario({
            ahora,
            zonaHoraria: n.zonaHoraria,
            hora: prefs.resumenDiarioHora,
          });
          if (
            d.enviar &&
            !(await notificacionEnviada(deps.db, {
              negocioId: n.negocioId,
              tipo: "resumen_diario",
              clave: d.fecha,
            }))
          ) {
            const texto = await textoResumenDiario(deps, n, d.fecha);
            if (texto !== null) {
              const r = await enviarAlDuenoUnaVez(deps, {
                negocioId: n.negocioId,
                tipo: "resumen_diario",
                clave: d.fecha,
                celular,
                texto,
                plantilla: {
                  nombre: deps.plantillas.alertaResumenDiario,
                  parametros: [textoParametro(texto)],
                },
              });
              if (r.estado === "enviado") hecho.diarios++;
            }
          }
        }
        if (prefs.resumenSemanal) {
          const s = debeEnviarResumenSemanal({
            ahora,
            zonaHoraria: n.zonaHoraria,
            dia: prefs.resumenSemanalDia,
            hora: prefs.resumenSemanalHora,
          });
          if (
            s.enviar &&
            !(await notificacionEnviada(deps.db, {
              negocioId: n.negocioId,
              tipo: "resumen_semanal",
              clave: s.fecha,
            }))
          ) {
            const texto = await textoResumenSemanal(deps, n);
            const r = await enviarAlDuenoUnaVez(deps, {
              negocioId: n.negocioId,
              tipo: "resumen_semanal",
              clave: s.fecha,
              celular,
              texto,
              plantilla: {
                nombre: deps.plantillas.alertaResumenSemanal,
                parametros: [textoParametro(texto)],
              },
            });
            if (r.estado === "enviado") hecho.semanales++;
          }
        }
      } catch (error) {
        hecho.errores++;
        deps.log("panel.resumen_error", { negocioId: n.negocioId, codigo: codigoDeError(error) });
      }
    }
    if (negocios.length < 200) break;
    despuesDe = negocios[negocios.length - 1]?.negocioId;
  }
  return hecho;
}
