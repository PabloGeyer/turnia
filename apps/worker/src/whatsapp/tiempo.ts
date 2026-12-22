import { NOMBRE_DIA } from "@turnia/core";

const formateadores = new Map<string, Intl.DateTimeFormat>();

function partes(d: Date, zona: string): Record<string, string> {
  let f = formateadores.get(zona);
  if (!f) {
    f = new Intl.DateTimeFormat("en-CA", {
      timeZone: zona,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    });
    formateadores.set(zona, f);
  }
  const p: Record<string, string> = {};
  for (const x of f.formatToParts(d)) if (x.type !== "literal") p[x.type] = x.value;
  return p;
}

/** Fecha y hora locales del negocio: `AAAA-MM-DDTHH:MM`. */
export function aLocalIso(d: Date, zona: string): string {
  const p = partes(d, zona);
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}`;
}

/** Hora de pared de un instante en la zona, codificada como si fuera UTC. */
function reloj(instante: number, zona: string): number {
  const p = partes(new Date(instante), zona);
  return Date.UTC(
    Number(p.year),
    Number(p.month) - 1,
    Number(p.day),
    Number(p.hour),
    Number(p.minute),
    Number(p.second),
  );
}

function desfase(instante: number, zona: string): number {
  const base = instante - (((instante % 1000) + 1000) % 1000);
  return reloj(base, zona) - base;
}

/** `AAAA-MM-DDTHH:MM` local → instante; `existe: false` si esa hora no existe (salto de horario de verano). */
export function deLocalIso(iso: string, zona: string): { instante: Date; existe: boolean } {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(iso);
  if (!m) throw new RangeError("fecha local inválida");
  const pared = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]));
  const dia = 86_400_000;
  const candidatos = [...new Set([desfase(pared - dia, zona), desfase(pared + dia, zona)])]
    .map((o) => pared - o)
    .filter((c) => reloj(c, zona) === pared)
    .sort((a, b) => a - b);
  const primero = candidatos[0];
  if (primero !== undefined) return { instante: new Date(primero), existe: true };
  // Hora inexistente (salto de horario de verano): el instante justo después del hueco.
  return { instante: new Date(pared - desfase(pared - dia, zona)), existe: false };
}

function nombreDelDia(fecha: string): string {
  const dia = new Date(`${fecha}T12:00:00Z`).getUTCDay();
  const clave = (["dom", "lun", "mar", "mie", "jue", "vie", "sab"] as const)[dia] ?? "lun";
  return NOMBRE_DIA[clave];
}

/** «viernes 15:30»; si el turno es dentro de más de 6 días se agrega la fecha: «viernes 15/01 15:30». */
export function diaYHora(inicio: Date, ahora: Date, zona: string): string {
  const iso = aLocalIso(inicio, zona);
  const [fecha = "", hora = ""] = iso.split("T");
  const lejos = inicio.getTime() - ahora.getTime() > 6 * 86_400_000;
  const [, mes = "", dia = ""] = fecha.split("-");
  return `${nombreDelDia(fecha)}${lejos ? ` ${dia}/${mes}` : ""} ${hora}`;
}

export function diaDeLaSemana(fecha: string): string {
  return nombreDelDia(fecha);
}

/** Pesos con punto de miles (es-AR), sin depender de los datos ICU del runtime. */
export function pesos(monto: number): string {
  return `$${String(monto).replace(/\B(?=(\d{3})+(?!\d))/g, ".")}`;
}
