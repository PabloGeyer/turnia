import type { EjecutorTools, LlamadaToolValidada, ResultadoEjecucionTool } from "@turnia/ai";
import { type ConfigNegocio, infoDe, type NombreToolBot } from "@turnia/core";
import {
  type CatalogoBot,
  cancelarTurno,
  consultarDisponibilidad,
  derivarConversacion,
  listarTurnosDeCliente,
  obtenerLinkSena,
  ReservaError,
  reprogramarTurno,
  reservarConSena,
  type TenantContext,
  type TurnoDeCliente,
} from "@turnia/db";
import type { DepsWhatsapp } from "./deps.js";
import { aLocalIso, deLocalIso, diaDeLaSemana } from "./tiempo.js";

/** Código estable con el que se deriva cuando el modelo pide una persona (nunca texto del cliente ni del modelo). */
export const MOTIVO_DERIVACION_BOT = "bot_derivo";

export interface ContextoEjecutor {
  negocioId: string;
  /** El usuario Bot del negocio (`asegurarUsuarioBot`): el motor lo trata como staff del negocio. */
  usuarioBotId: string;
  conversacionId: string;
  /** El cliente de la conversación: el ÚNICO dueño de los turnos que el bot puede mover. */
  clienteId: string;
  telefono: string;
  nombre: string | null;
  config: ConfigNegocio;
  catalogo: CatalogoBot;
  /** Se aborta si vence el plazo del turno o se pierde el candado: el ejecutor deja de actuar. */
  signal?: AbortSignal;
}

/** Lo que el ejecutor dejó pendiente de hacer una vez enviada la respuesta. */
export interface EstadoEjecucion {
  /** Se pidió derivar a una persona: se deriva DESPUÉS de guardar la respuesta (el guard prohíbe escribir pausado). */
  derivar: boolean;
  /** Reservas con seña de este turno del bot: el link llega aparte (`enviar-link-sena`) si no vino en línea. */
  reservasConSena: { turnoId: string; pagoId: string; link: string | null }[];
  /** El bot ya cambió algo en la agenda (reservó, reprogramó o canceló): un reintento no debe repetirlo. */
  huboEscrituras: boolean;
}

const normalizar = (s: string) =>
  s.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replace(/\s+/g, " ").trim();

type Resolucion<T> = { ok: true; item: T } | { ok: false; resultado: ResultadoEjecucionTool };

/** Clave o nombre exactos (sin tildes ni mayúsculas); si no, un único nombre que lo contenga. Solo activos. */
function resolver<T extends { clave: string; nombre: string; activo: boolean }>(
  items: T[],
  pedido: string,
  que: "servicio" | "profesional",
): Resolucion<T> {
  const p = normalizar(pedido);
  const activos = items.filter((i) => i.activo);
  const exacto = activos.filter((i) => normalizar(i.clave) === p || normalizar(i.nombre) === p);
  const candidatos =
    exacto.length > 0
      ? exacto
      : activos.filter((i) => p.length >= 3 && normalizar(i.nombre).includes(p));
  const [uno] = candidatos;
  if (candidatos.length === 1 && uno) return { ok: true, item: uno };
  if (candidatos.length > 1) {
    return {
      ok: false,
      resultado: {
        ok: false,
        codigo: `${que}_ambiguo`,
        mensaje: `Hay más de un ${que} que coincide: preguntale cuál.`,
        datos: { opciones: candidatos.map((c) => c.nombre) },
      },
    };
  }
  return {
    ok: false,
    resultado: {
      ok: false,
      codigo: `${que}_no_encontrado`,
      mensaje: `No existe ese ${que} en el negocio.`,
      datos: { opciones: activos.map((c) => c.nombre) },
    },
  };
}

function errorDeMotor(error: unknown): ResultadoEjecucionTool {
  if (error instanceof ReservaError) {
    switch (error.codigo) {
      case "horario_ocupado":
        return { ok: false, codigo: "horario_ocupado", mensaje: "Ese horario ya está ocupado." };
      case "horario_no_disponible":
      case "servicio_no_disponible":
      case "profesional_no_disponible":
        return { ok: false, codigo: error.codigo, mensaje: error.message };
      case "turno_no_encontrado":
      case "turno_ya_cancelado":
        return { ok: false, codigo: "turno_no_encontrado", mensaje: "No encontré ese turno." };
      case "turno_no_cancelable":
      case "turno_pasado":
        return {
          ok: false,
          codigo: "fuera_de_politica",
          mensaje: "Ese turno ya no se puede modificar.",
        };
      case "cliente_invalido":
      case "datos_invalidos":
        return { ok: false, codigo: "datos_invalidos", mensaje: "Los datos no son válidos." };
      default:
        break;
    }
  }
  return { ok: false, codigo: "error_interno", mensaje: "No pude completar la acción." };
}

const dormir = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * El `EjecutorTools` del bot (S4): el modelo pide, esto ejecuta con el motor de turnos como el usuario Bot del negocio,
 * bajo RLS (`withTenant`), y valida lo que el motor no valida: el Bot es staff y puede tocar CUALQUIER turno del negocio,
 * así que reprogramar y cancelar solo alcanzan los turnos cuyo `cliente_id` es el de ESTA conversación (los demás —y los
 * de otros negocios— responden `turno_no_encontrado`, con o sin `turnoId`).
 */
export function crearEjecutor(
  deps: DepsWhatsapp,
  c: ContextoEjecutor,
): { ejecutor: EjecutorTools; estado: EstadoEjecucion } {
  const ctx: TenantContext = { usuarioId: c.usuarioBotId, negocioId: c.negocioId };
  const zona = c.config.zonaHoraria;
  const estado: EstadoEjecucion = { derivar: false, reservasConSena: [], huboEscrituras: false };

  const propios = () =>
    listarTurnosDeCliente(deps.dbApp, ctx, { clienteId: c.clienteId, ahora: deps.ahora() });

  async function turnoDelCliente(turnoId: string | undefined): Promise<Resolucion<TurnoDeCliente>> {
    const turnos = await propios();
    if (turnoId !== undefined) {
      const t = turnos.find((x) => x.id === turnoId && x.clienteId === c.clienteId);
      if (t) return { ok: true, item: t };
      return {
        ok: false,
        resultado: { ok: false, codigo: "turno_no_encontrado", mensaje: "No encontré ese turno." },
      };
    }
    const [primero] = turnos;
    if (turnos.length === 1 && primero) return { ok: true, item: primero };
    if (turnos.length === 0) {
      return {
        ok: false,
        resultado: {
          ok: false,
          codigo: "turno_no_encontrado",
          mensaje: "El cliente no tiene turnos próximos.",
        },
      };
    }
    return {
      ok: false,
      resultado: {
        ok: false,
        codigo: "turno_ambiguo",
        mensaje: "El cliente tiene varios turnos: preguntale cuál.",
        datos: { turnos: turnos.map((t) => resumen(t)) },
      },
    };
  }

  const resumen = (t: TurnoDeCliente) => ({
    turnoId: t.id,
    servicio: t.servicioNombre,
    profesional: t.profesionalNombre,
    inicio: aLocalIso(t.inicio, zona),
    estado: t.estado,
  });

  function instanteLocal(inicio: string): Resolucion<Date> {
    const r = deLocalIso(inicio, zona);
    if (!r.existe) {
      return {
        ok: false,
        resultado: {
          ok: false,
          codigo: "horario_no_disponible",
          mensaje: "Esa hora no existe ese día.",
        },
      };
    }
    return { ok: true, item: r.instante };
  }

  async function esperarLink(turnoId: string) {
    const limite = Date.now() + deps.esperaLinkMs;
    for (;;) {
      const l = await obtenerLinkSena(deps.dbApp, ctx, turnoId);
      if (l?.link || l?.linkError || Date.now() >= limite) return l;
      await dormir(Math.min(300, Math.max(limite - Date.now(), 1)));
    }
  }

  async function ejecutarTool(llamada: LlamadaToolValidada): Promise<ResultadoEjecucionTool> {
    switch (llamada.nombre) {
      case "consultarDisponibilidad": {
        const a = llamada.args;
        const s = resolver(c.catalogo.servicios, a.servicio, "servicio");
        if (!s.ok) return s.resultado;
        let profesionalId = "cualquiera";
        if (a.profesional && normalizar(a.profesional) !== "cualquiera") {
          const p = resolver(c.catalogo.profesionales, a.profesional, "profesional");
          if (!p.ok) return p.resultado;
          profesionalId = p.item.id;
        }
        const slots = await consultarDisponibilidad(deps.dbApp, ctx, {
          servicioId: s.item.id,
          profesionalId,
          desde: a.desde,
          hasta: a.hasta ?? a.desde,
          ahora: deps.ahora(),
        });
        if (slots.length === 0) {
          return {
            ok: false,
            codigo: "sin_disponibilidad",
            mensaje: "No hay horarios libres en esas fechas.",
          };
        }
        const porDia = new Map<string, string[]>();
        for (const slot of slots) {
          const [fecha = "", hora = ""] = aLocalIso(slot.inicio, zona).split("T");
          const horas = porDia.get(fecha) ?? [];
          horas.push(hora);
          porDia.set(fecha, horas);
        }
        const servicioCfg = c.config.servicios.find((x) => x.clave === s.item.clave);
        return {
          ok: true,
          datos: {
            servicio: s.item.nombre,
            ...(servicioCfg
              ? { duracionMin: servicioCfg.duracionMin, precio: servicioCfg.precio }
              : {}),
            dias: [...porDia.entries()].slice(0, 7).map(([fecha, horas]) => ({
              fecha,
              dia: diaDeLaSemana(fecha),
              horarios: horas.slice(0, 12),
            })),
          },
        };
      }

      case "reservarTurno": {
        const a = llamada.args;
        const s = resolver(c.catalogo.servicios, a.servicio, "servicio");
        if (!s.ok) return s.resultado;
        let profesionalId = "cualquiera";
        if (normalizar(a.profesional) !== "cualquiera") {
          const p = resolver(c.catalogo.profesionales, a.profesional, "profesional");
          if (!p.ok) return p.resultado;
          profesionalId = p.item.id;
        }
        const inicio = instanteLocal(a.inicio);
        if (!inicio.ok) return inicio.resultado;
        const reserva = await reservarConSena(deps.dbApp, ctx, {
          servicioId: s.item.id,
          profesionalId,
          inicio: inicio.item,
          cliente: { nombre: a.nombreCliente ?? c.nombre ?? "Cliente", telefono: c.telefono },
          clienteId: c.clienteId,
          ahora: deps.ahora(),
        });
        estado.huboEscrituras = true;
        const { turno, pago } = reserva;
        const turnoVista = (
          await listarTurnosDeCliente(deps.dbApp, ctx, {
            clienteId: c.clienteId,
            ahora: deps.ahora(),
          })
        ).find((t) => t.id === turno.id);
        const base = {
          turnoId: turno.id,
          servicio: s.item.nombre,
          profesional: turnoVista?.profesionalNombre ?? null,
          inicio: aLocalIso(turno.inicio, zona),
          precio: turno.precio,
          estado: turno.estado,
        };
        if (!pago) return { ok: true, datos: { ...base, requiereSena: false, senaMonto: 0 } };

        // La seña: el link lo crea el job `crear-link-sena` (la única pieza con los tokens de Mercado Pago).
        try {
          await deps.encolarLinkSena({ negocioId: c.negocioId, pagoId: pago.id });
        } catch {
          deps.log("wa.link_no_encolado", { pagoId: pago.id });
        }
        const venceLocal = turno.venceAt ? aLocalIso(turno.venceAt, zona) : null;
        const sena = {
          ...base,
          requiereSena: true,
          pagoId: pago.id,
          senaMonto: pago.monto,
          ...(venceLocal ? { venceLocal } : {}),
        };
        const l = await esperarLink(turno.id);
        if (l?.link) {
          estado.reservasConSena.push({ turnoId: turno.id, pagoId: pago.id, link: l.link });
          return { ok: true, datos: { ...sena, linkPago: l.link } };
        }
        if (l?.linkError) {
          // Sin link no hay forma de pagar: no se retiene el horario con una seña imposible.
          await cancelarTurno(deps.dbApp, ctx, {
            turnoId: turno.id,
            ahora: deps.ahora(),
            quienCancela: "negocio",
          }).catch(() => undefined);
          deps.log("wa.reserva_sin_link", { pagoId: pago.id, linkError: l.linkError });
          return {
            ok: false,
            codigo: "error_interno",
            mensaje: "No se pudo generar el link de pago de la seña; el turno no quedó reservado.",
          };
        }
        estado.reservasConSena.push({ turnoId: turno.id, pagoId: pago.id, link: null });
        return {
          ok: true,
          codigo: "link_pendiente",
          mensaje:
            "El turno quedó reservado; el link de la seña se lo mando el sistema en unos minutos.",
          datos: sena,
        };
      }

      case "reprogramarTurno": {
        const t = await turnoDelCliente(llamada.args.turnoId);
        if (!t.ok) return t.resultado;
        if (t.item.estado !== "reservado") {
          return {
            ok: false,
            codigo: "fuera_de_politica",
            mensaje:
              "El turno todavía espera el pago de la seña: no se puede reprogramar hasta que se acredite (se puede cancelar y reservar de nuevo).",
          };
        }
        const nuevo = instanteLocal(llamada.args.nuevoInicio);
        if (!nuevo.ok) return nuevo.resultado;
        const r = await reprogramarTurno(deps.dbApp, ctx, {
          turnoId: t.item.id,
          nuevoInicio: nuevo.item,
          ahora: deps.ahora(),
        });
        estado.huboEscrituras = true;
        return {
          ok: true,
          datos: {
            turnoId: r.nuevo.id,
            servicio: t.item.servicioNombre,
            profesional: t.item.profesionalNombre,
            inicio: aLocalIso(r.nuevo.inicio, zona),
            estado: r.nuevo.estado,
          },
        };
      }

      case "cancelarTurno": {
        const t = await turnoDelCliente(llamada.args.turnoId);
        if (!t.ok) return t.resultado;
        const r = await cancelarTurno(deps.dbApp, ctx, {
          turnoId: t.item.id,
          ahora: deps.ahora(),
          quienCancela: "cliente",
        });
        estado.huboEscrituras = true;
        return {
          ok: true,
          datos: {
            turnoId: r.turno.id,
            servicio: t.item.servicioNombre,
            inicio: aLocalIso(t.item.inicio, zona),
            cancelado: true,
            reembolsable: r.reembolsable,
            reembolso: r.reembolso,
          },
        };
      }

      case "consultarInfo": {
        const info = infoDe(c.config);
        const servicios = c.config.servicios
          .filter((x) => x.activo)
          .map((x) => ({ nombre: x.nombre, duracionMin: x.duracionMin, precio: x.precio }));
        const todo = {
          direccion: { direccion: info.direccion ?? null, comoLlegar: info.comoLlegar ?? null },
          medios_de_pago: {
            mediosDePago: info.mediosDePago,
            otroMedioDePago: info.otroMedioDePago ?? null,
          },
          datos_utiles: { datosUtiles: info.datosUtiles },
          horarios: { horarios: c.config.horarios },
          servicios: { servicios },
        };
        const tema = llamada.args.tema;
        return { ok: true, datos: tema ? { tema, ...todo[tema] } : { ...todo } };
      }

      case "derivarAPersona": {
        estado.derivar = true;
        return { ok: true, datos: { derivada: true } };
      }
    }
  }

  return {
    estado,
    ejecutor: {
      async ejecutar(llamada) {
        const nombre: NombreToolBot = llamada.nombre;
        if (c.signal?.aborted) {
          deps.log("wa.tool_abortada", { tool: nombre });
          return { ok: false, codigo: "error_interno", mensaje: "El turno del bot ya terminó." };
        }
        try {
          return await ejecutarTool(llamada);
        } catch (error) {
          const r = errorDeMotor(error);
          deps.log("wa.tool_error", { tool: nombre, codigo: r.codigo });
          return r;
        }
      },
    },
  };
}

/** Deriva la conversación a una persona (después de guardar la respuesta). Idempotente; reintenta ante un fallo de la base. */
export async function derivarAPersona(
  deps: DepsWhatsapp,
  conversacionId: string,
  motivo = MOTIVO_DERIVACION_BOT,
): Promise<void> {
  for (let intento = 1; ; intento++) {
    try {
      await derivarConversacion(deps.db, { conversacionId, motivo, ahora: deps.ahora() });
      return;
    } catch (error) {
      if (intento >= 3) throw error;
      await dormir(100 * intento);
    }
  }
}
