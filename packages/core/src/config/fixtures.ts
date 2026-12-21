import type { ConfigNegocio } from "./schema.js";

/** Configuración de referencia del README (usada por los tests). */
export function configEjemplo(): ConfigNegocio {
  return {
    zonaHoraria: "America/Argentina/Buenos_Aires",
    anticipacion: { minMinutos: 60, maxDias: 30 },
    atiendeFeriados: false,
    sena: { tipo: "fija", valor: 3000, reembolsableHastaHoras: 24 },
    servicios: [
      {
        clave: "corte",
        nombre: "Corte",
        duracionMin: 30,
        precio: 7000,
        margenMin: 0,
        sena: { tipo: "heredar" },
        activo: true,
      },
      {
        clave: "barba",
        nombre: "Barba",
        duracionMin: 20,
        precio: 4000,
        margenMin: 0,
        sena: { tipo: "heredar" },
        activo: true,
      },
      {
        clave: "corte-barba",
        nombre: "Corte + barba",
        duracionMin: 45,
        precio: 10000,
        margenMin: 0,
        sena: { tipo: "heredar" },
        activo: true,
      },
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
    bloqueos: [],
  };
}
