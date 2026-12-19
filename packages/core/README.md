# @turnia/core

Dominio de Turnia: motores de reglas fijas, esquemas y herramientas de agentes.

## Motor de disponibilidad (`turnos/`)

Cálculo **puro** (sin DB, sin I/O, sin `Date.now()`) de los horarios reservables.

```ts
import { calcularDisponibilidad, elegirProfesional } from "@turnia/core";

const slots = calcularDisponibilidad({
  negocio: { franjas: [{ dia: 1, desde: "10:00", hasta: "20:00" }] },
  servicios: [{ id: "corte", duracionMin: 30, margenMin: 0 }],
  profesionales: [{ id: "ana", servicioIds: ["corte"] }],
  consulta: { servicioId: "corte", profesionalId: "cualquiera", desde: "2026-03-02", hasta: "2026-03-08", ahora },
});
const profesionalId = elegirProfesional(slots[0], turnosOcupados);
```

Reglas: grilla de 15 min alineada a la hora local (S6); servicio + margen deben entrar
en una franja (S5); franjas propias del profesional reemplazan las del negocio; francos,
bloqueos (negocio o profesional) y feriados (`atiendeFeriados`, S9); anticipación mín.
60 min / máx. 30 días, ambos límites inclusivos (S8); el margen ocupa al profesional pero
el turno visible dura `duracionMin` (S11); intervalos semiabiertos (tocarse está permitido);
solo profesionales que realizan el servicio (S7). Con `"cualquiera"` hay un slot por
horario con todos los libres (S4); `elegirProfesional` asigna al de menos minutos
ocupados ese día y, en empate, al de menor id.

Zona horaria IANA (por defecto `America/Argentina/Buenos_Aires`) vía `Intl`, correcta con
DST: las horas inexistentes no se ofrecen y una hora repetida se ofrece una vez (primera
ocurrencia). Entradas inválidas lanzan `DisponibilidadError`.

## Seña (`turnos/sena.ts`)

Reglas puras, montos en pesos enteros (S10, S3). Config del negocio: `{ tipo: "ninguna" }`,
`{ tipo: "fija", monto }` o `{ tipo: "porcentaje", porcentaje }` (1–100); cada servicio
puede `"heredar"` (por defecto) o definir la suya, incluso `ninguna`.

```ts
import { calcularSena, senaReembolsable } from "@turnia/core";

calcularSena(7000, { tipo: "fija", monto: 3000 }); // 3000
calcularSena(7000, { tipo: "fija", monto: 3000 }, { tipo: "porcentaje", porcentaje: 10 }); // 700
senaReembolsable({ inicioTurno, canceladoEn, reembolsableHastaHoras: 24 });
```

Porcentaje: redondeo a pesos enteros, mitad hacia arriba. Fija: se limita al precio.
Precio 0 → 0. Reembolso: cancelar al menos N h antes (por defecto 24) — exactamente N h
cuenta como reembolsable; después queda no reembolsable. Entradas inválidas lanzan `SenaError`.
