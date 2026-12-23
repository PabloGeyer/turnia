/**
 * Resumen determinístico, armado por código (sin IA) solo con las métricas dadas: es lo que se manda
 * en modo falso, sin clave de DeepSeek, o cuando el modelo escribió algo que no pasa las verificaciones.
 */
import { enlacesNoVerificados } from "../bot/proteccion.js";
import { MESES } from "./numeros.js";
import type { EntradaResumen } from "./tipos.js";

export const MAX_CARACTERES_RESUMEN = 600;
const MAX_NOMBRE = 40;

/** Pesos con puntos de miles: 63000 → «$63.000». */
export function pesos(n: number): string {
  return `$${Math.round(n)
    .toString()
    .replace(/\B(?=(\d{3})+(?!\d))/g, ".")}`;
}

/** 12.5 → «12,5»; 18 → «18» (hasta un decimal, coma decimal). */
export function porcentaje(n: number): string {
  const r = Math.round(Math.abs(n) * 10) / 10;
  return `${Number.isInteger(r) ? r : r.toString().replace(".", ",")}%`;
}

/** Nombre apto para repetir: una línea, corto y sin nada que parezca link. */
export function nombreSeguro(nombre: string): string {
  const n = nombre.replace(/\s+/g, " ").trim().slice(0, MAX_NOMBRE).trim();
  return n === "" || enlacesNoVerificados(n).length > 0 ? "tu negocio" : n;
}

function rango(periodo: EntradaResumen["periodo"]): string {
  const d = /^\d{4}-(\d{2})-(\d{2})$/.exec(periodo.desde);
  const h = /^\d{4}-(\d{2})-(\d{2})$/.exec(periodo.hasta);
  if (!d || !h) return "de la semana";
  const mes = MESES[Number(h[1]) - 1];
  return `del ${Number(d[2])} al ${Number(h[2])}${mes ? ` de ${mes}` : ""}`;
}

function personas(n: number): string {
  return n === 1 ? "1 persona" : `${n} personas`;
}

/** Una sola recomendación, por prioridad: ausentismo → ocupación baja → ingresos a la baja → todo bien. */
export function recomendar(e: EntradaResumen): string {
  const { metricas: m, config } = e;
  if (m.ausentismo.cantidad > 0 && m.ausentismo.pct >= 10) {
    if (!config.sena.activa) return "¿Querés activar la seña para que no te dejen plantado?";
    const hoy =
      config.sena.monto !== undefined
        ? ` (hoy es de ${pesos(config.sena.monto)})`
        : config.sena.porcentaje !== undefined
          ? ` (hoy es del ${porcentaje(config.sena.porcentaje)})`
          : "";
    return `¿Querés subir la seña${hoy}?`;
  }
  if (m.ocupacionPct !== null && m.ocupacionPct < 40) {
    return "La agenda quedó con lugar libre: ¿querés armar una promo o abrir más horarios en los momentos más pedidos?";
  }
  const v = m.ingresos.variacionPct;
  if (v !== null && v < -10) {
    return "Los ingresos bajaron: ¿querés revisar tus horarios y servicios para recuperarlos?";
  }
  if (m.masPedidos.horarios.length > 0) {
    return "Te recomiendo mantener libres tus horarios más pedidos: ¿querés revisarlos?";
  }
  return "Todo en orden: ¿querés revisar tus servicios y horarios para seguir creciendo?";
}

/** Todo el resumen sale de las métricas: ningún número que no esté en la entrada. */
export function plantillaResumen(e: EntradaResumen): string {
  const { metricas: m } = e;
  const t = m.turnosPorEstado;
  const hayTurnos = t.completados + t.cancelados + t.ausentes + t.pendientes > 0;
  const sinDatos = !hayTurnos && m.ingresos.periodo === 0 && m.ingresos.anterior === 0;
  const encabezado = `Hola! Tu resumen ${rango(e.periodo)} en ${nombreSeguro(e.negocio.nombre)}:`;
  const reco = recomendar(e);

  if (sinDatos) {
    return `${encabezado} no hubo turnos ni ingresos, así que no hay datos para resumir. ${reco}`;
  }

  // Más importante primero; si el mensaje se pasa de largo se sacan desde el final.
  const lineas: string[] = [];
  const ing = m.ingresos;
  if (ing.periodo === 0) lineas.push("Ingresos: no hubo ingresos.");
  else if (ing.anterior === 0 || ing.variacionPct === null) {
    lineas.push(`Ingresos: ${pesos(ing.periodo)} (sin ingresos la semana anterior).`);
  } else {
    const dir = ing.variacionPct < 0 ? "-" : ing.variacionPct > 0 ? "+" : "";
    lineas.push(
      `Ingresos: ${pesos(ing.periodo)} (${dir}${porcentaje(ing.variacionPct)} vs ${pesos(ing.anterior)} la semana anterior).`,
    );
  }
  if (m.ausentismo.cantidad > 0) {
    lineas.push(
      `Faltaron ${personas(m.ausentismo.cantidad)} (${porcentaje(m.ausentismo.pct)}): ${pesos(m.ausentismo.plataPerdida)} perdidos.`,
    );
  }
  if (m.ocupacionPct !== null) lineas.push(`Ocupación: ${porcentaje(m.ocupacionPct)}.`);
  if (hayTurnos) {
    lineas.push(
      `Turnos: ${t.completados} completados, ${t.cancelados} cancelados, ${t.ausentes} ausentes.`,
    );
  }
  const dia = m.masPedidos.dias[0]?.etiqueta;
  const hora = m.masPedidos.horarios[0]?.etiqueta;
  if (dia || hora) lineas.push(`Lo más pedido: ${[dia, hora].filter(Boolean).join(" a las ")}.`);
  lineas.push(
    `Clientes: ${m.clientes.nuevos} nuevos, ${m.clientes.recurrentes} recurrentes, ${m.clientes.dejaronDeVenir} dejaron de venir.`,
  );

  const armar = (ls: string[]) => [encabezado, ...ls, reco].join("\n");
  while (lineas.length > 1 && armar(lineas).length > MAX_CARACTERES_RESUMEN) lineas.pop();
  return armar(lineas);
}
