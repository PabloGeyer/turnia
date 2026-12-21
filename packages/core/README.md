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

## Configuración del negocio (`config/`)

`ConfigNegocioSchema` (Zod) describe toda la configuración reservable de un negocio en una
forma estable, sin IDs de base (la identidad es la `clave`, un slug como `corte-barba`).
La escribe la IA, se valida con Zod y recién después se aplica sobre el motor de turnos.
Los mensajes de error están en español: se muestran al comerciante y se devuelven a la IA.

```ts
import { ConfigNegocioSchema, configVacia, diffConfig } from "@turnia/core";

const propuesta = ConfigNegocioSchema.parse({
  anticipacion: { minMinutos: 60, maxDias: 30 },
  atiendeFeriados: false,
  sena: { tipo: "fija", valor: 3000, reembolsableHastaHoras: 24 },
  servicios: [{ clave: "corte", nombre: "Corte", duracionMin: 30, precio: 7000 }],
  profesionales: [{ clave: "lucas", nombre: "Lucas", servicios: ["corte"] }],
  horarios: { mar: [{ desde: "10:00", hasta: "20:00" }] },
  bloqueos: [{ desde: "2026-12-24", hasta: "2026-12-24", motivo: "Nochebuena" }],
});
diffConfig(configVacia(), propuesta); // [{ grupo, tipo, entidad, clave, campo?, antes?, despues?, texto }]
```

- **Negocio:** `zonaHoraria` (IANA; por defecto `America/Argentina/Buenos_Aires`),
  `anticipacion { minMinutos, maxDias }`, `atiendeFeriados`, `sena { tipo, valor?, reembolsableHastaHoras }`.
- **Servicios:** `clave`, `nombre`, `duracionMin` (> 0, múltiplo de 5), `precio` (entero ≥ 0),
  `margenMin` (≥ 0, por defecto 0), `sena` (`heredar` por defecto | `ninguna` | `fija` | `porcentaje` + `valor`), `activo`.
- **Seña:** `fija` exige `valor` > 0; `porcentaje` 1–100; `ninguna`/`heredar` no admiten `valor`
  (espejo de los CHECK de `config_turnos` y `servicio`).
- **Profesionales:** `clave`, `nombre`, `servicios` (claves existentes), `horarios?` propios
  (reemplazan a los del negocio, aunque estén vacíos), `francos` (días `lun`…`dom`), `activo`.
- **Horarios:** por día (`lun`, `mar`, `mie`, `jue`, `vie`, `sab`, `dom`), una lista de franjas
  `{ desde, hasta }` "HH:MM" (turno cortado = varias franjas; `hasta` admite `24:00`); sin
  superposiciones; día ausente = cerrado.
- **Bloqueos:** `desde`/`hasta` como fecha local (`2026-12-24`, día completo, inclusive) o fecha y
  hora (`2026-12-24T14:00`), `profesional?` (clave; ausente = todo el negocio), `motivo`.

**Límites** (todos con mensaje en español; superarlos es un error de validación, nunca llega a la base):
`precio` y seña `fija` ≤ 10.000.000; `duracionMin` ≤ 1440; `margenMin` ≤ 240;
`anticipacion.minMinutos` ≤ 10080 y `maxDias` ≤ 365; `reembolsableHastaHoras` ≤ 720; `nombre` y `clave`
≤ 80 caracteres; `motivo` ≤ 200; sin caracteres de control (NUL, saltos de línea, tabulaciones) en
`nombre` ni `motivo`; hasta 100 servicios, 50 profesionales y 500 bloqueos.

Refinamientos entre campos: claves únicas, profesionales y bloqueos que apuntan a claves
existentes, franjas sin superposición. Los campos desconocidos se rechazan.

`diffConfig(actual, propuesta)` devuelve los cambios en español rioplatense y en forma
estructurada para la UI, siempre en el mismo orden (servicios, profesionales, horarios, seña,
anticipación, feriados, zona horaria, bloqueos; dentro de cada colección: agregados,
modificados, eliminados). Identidad por `clave`; precios como `$35.000`. Sin cambios → `[]`.
`configVacia()` es la config por defecto de un negocio nuevo.
