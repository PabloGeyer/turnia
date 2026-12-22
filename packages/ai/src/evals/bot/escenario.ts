/**
 * Escenario compartido por los tests y los evals del bot: una barbería de ejemplo y un ejecutor
 * simulado del motor. Vive en `src/evals` (no entra en `dist`): no es parte del runtime.
 */
import { type ConfigNegocio, configVacia, type ServicioConfig } from "@turnia/core";
import type {
  EjecutorTools,
  LlamadaToolValidada,
  ResultadoEjecucionTool,
} from "../../bot/tipos.js";

/** Un lunes; el viernes siguiente es 2026-12-11. */
export const AHORA_BOT = "2026-12-07T15:00:00-03:00";
export const VIERNES = "2026-12-11";
export const HORAS_LIBRES = ["11:00", "15:30", "17:00"] as const;
export const LINK_SENA = "https://pago.simulado.test/sena/abc123";
export const TURNO_ID = "5b0f7c9e-3c1d-4f6a-9d3e-2a7b8c9d0e1f";

function servicio(clave: string, nombre: string, duracionMin: number, precio: number) {
  return {
    clave,
    nombre,
    duracionMin,
    precio,
    margenMin: 0,
    sena: { tipo: "heredar" },
    activo: true,
  } satisfies ServicioConfig;
}

/** Barbería con dos profesionales, de martes a sábado, seña fija de $3.000 y info cargada. */
export function barberiaBot(): ConfigNegocio {
  return {
    ...configVacia(),
    sena: { tipo: "fija", valor: 3000, reembolsableHastaHoras: 24 },
    servicios: [
      servicio("corte", "Corte", 30, 7000),
      servicio("barba", "Barba", 20, 4000),
      servicio("corte-barba", "Corte + barba", 45, 10000),
    ],
    profesionales: [
      {
        clave: "lucas",
        nombre: "Lucas",
        servicios: ["corte", "barba", "corte-barba"],
        francos: [],
        activo: true,
      },
      {
        clave: "mati",
        nombre: "Mati",
        servicios: ["corte", "corte-barba"],
        francos: [],
        activo: true,
      },
    ],
    horarios: Object.fromEntries(
      ["mar", "mie", "jue", "vie", "sab"].map((d) => [d, [{ desde: "10:00", hasta: "20:00" }]]),
    ),
    info: {
      direccion: "Av. Corrientes 1234, CABA",
      mediosDePago: ["efectivo", "mercadopago", "transferencia"],
      datosUtiles: [
        {
          pregunta: "¿Tienen estacionamiento?",
          respuesta: "No, pero hay una cochera a media cuadra.",
        },
      ],
    },
  };
}

export const CLIENTE_BOT = { nombre: "Nico", telefono: "+5491122334455" } as const;

function abierto(fecha: string): boolean {
  const dia = new Date(`${fecha}T12:00:00Z`).getUTCDay();
  return dia >= 2 && dia <= 6;
}

export interface EjecutorSimulado extends EjecutorTools {
  /** Llamadas recibidas (ya validadas), en orden. */
  readonly llamadas: LlamadaToolValidada[];
}

/** Motor simulado: el viernes (y cualquier martes a sábado) hay 11:00, 15:30 y 17:00 libres. */
export function ejecutorSimulado(config: ConfigNegocio = barberiaBot()): EjecutorSimulado {
  const llamadas: LlamadaToolValidada[] = [];
  const ocupados = new Set<string>();
  const libre = (inicio: string): boolean =>
    abierto(inicio.slice(0, 10)) &&
    (HORAS_LIBRES as readonly string[]).includes(inicio.slice(11)) &&
    !ocupados.has(inicio);

  return {
    llamadas,
    async ejecutar(llamada): Promise<ResultadoEjecucionTool> {
      llamadas.push(llamada);
      switch (llamada.nombre) {
        case "consultarDisponibilidad": {
          const { desde, hasta = desde, servicio: s } = llamada.args;
          const huecos: { fecha: string; horas: string[] }[] = [];
          for (let d = new Date(`${desde}T12:00:00Z`); huecos.length < 7; ) {
            const fecha = d.toISOString().slice(0, 10);
            if (fecha > hasta) break;
            const horas = HORAS_LIBRES.filter((h) => libre(`${fecha}T${h}`));
            if (horas.length > 0) huecos.push({ fecha, horas: [...horas] });
            d = new Date(d.getTime() + 86_400_000);
          }
          return huecos.length === 0
            ? { ok: false, codigo: "sin_disponibilidad" }
            : { ok: true, datos: { servicio: s, profesional: "Lucas", huecos } };
        }
        case "reservarTurno":
        case "reprogramarTurno": {
          const inicio =
            llamada.nombre === "reservarTurno" ? llamada.args.inicio : llamada.args.nuevoInicio;
          if (!libre(inicio)) return { ok: false, codigo: "horario_ocupado" };
          ocupados.add(inicio);
          return llamada.nombre === "reservarTurno"
            ? {
                ok: true,
                datos: {
                  turnoId: TURNO_ID,
                  inicio,
                  estado: "pendiente_de_pago",
                  senaMonto: 3000,
                  linkPago: LINK_SENA,
                },
              }
            : { ok: true, datos: { turnoId: TURNO_ID, inicio, estado: "confirmado" } };
        }
        case "cancelarTurno":
          return { ok: true, datos: { cancelado: true, senaReembolsable: true } };
        case "consultarInfo": {
          const info = config.info ?? { mediosDePago: [], datosUtiles: [] };
          switch (llamada.args.tema) {
            case "direccion":
              return { ok: true, datos: { direccion: info.direccion ?? null } };
            case "medios_de_pago":
              return {
                ok: true,
                datos: { mediosDePago: info.mediosDePago, otro: info.otroMedioDePago ?? null },
              };
            case "datos_utiles":
              return { ok: true, datos: { datosUtiles: info.datosUtiles } };
            default:
              return { ok: true, datos: info };
          }
        }
        case "derivarAPersona":
          return { ok: true, datos: { derivado: true } };
      }
    },
  };
}
