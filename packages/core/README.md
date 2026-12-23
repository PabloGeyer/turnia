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

## Pagos (Fase 4) (`pagos/`)

Reglas puras (sin I/O; solo `node:crypto`). Instantes en ms epoch UTC.

- **Estados**: turno `pendiente_sena | reservado | cancelado | completado | ausente`; pago
  `pendiente | aprobado | rechazado | reembolso_pendiente | reembolsado | reembolso_fallido`.
  `transicionarTurno` / `transicionarPago` devuelven el nuevo estado o lanzan `PagosError`
  (`pendiente_sena → reservado | cancelado`). La tabla de pago se exporta como `TRANSICIONES_PAGO`:
  `rechazado → aprobado` (pago tardío tras vencer), `reembolso_fallido → reembolso_pendiente | reembolsado`;
  es espejo del trigger `pago_validar` de `@turnia/db` y un test de esa base compara ambas tablas par por par.
- **Reintentos de reembolso**: `REEMBOLSO_INTENTOS_MAXIMO = 5` y `puedeReintentarReembolso(intentos)`: tras 5
  reembolsos fallidos ya no se reintenta solo (queda `reembolso_fallido` y se informa).
- **Aprobación tardía**: `resolverPagoAprobado({ estadoTurno, venceEn, ahora })` →
  `confirmar`, `reembolsar_automatico` (turno vencido —inclusive en `venceEn`— o cancelado) o `nada`.
- **Vencimiento (S6)**: `venceEn(creadoEn, minutos = 30)` (plazo entero 5–1440) y
  `estaVencido({ estado, venceEn }, ahora)` (solo `pendiente_sena`, `ahora >= venceEn`).
- **Reembolso (S7–S9)**: `decidirReembolso({ quienCancela, inicioTurno, canceladoEn, reembolsableHastaHoras, pago })`
  → `{ reembolsar, motivo }`. Negocio: siempre; cliente: `senaReembolsable`. Sin pago aprobado → no;
  ya reembolsado/en curso → no-op; `reembolso_fallido` se reintenta mientras `pago.intentos < 5`
  (después `{ reembolsar: false, motivo: "reintentos_agotados" }`). Sin comisión de Turnia (S9).
- **Firma de MP (S3)**: `verificarFirmaMP({ xSignature, xRequestId, dataId, secreto, ahora, toleranciaSeg = 300 })`
  según https://www.mercadopago.com.ar/developers/es/docs/your-integrations/notifications/webhooks
  (HMAC-SHA256 del manifest `id:..;request-id:..;ts:..;`, `timingSafeEqual`, anti-replay por `ts`).
  Devuelve `{ ok: true, ts }` o `{ ok: false, motivo }`; nunca lanza (ni con `dataId`/`xRequestId` que no sean
  string). `ts` puede venir en segundos o en milisegundos: se normaliza a ms.
- **Tokens (S3)**: `cifrarToken` / `descifrarToken` con AES-256-GCM, formato
  `v1:<iv>:<tag>:<ct>` (base64url). `claveDesdeEnv(PAGOS_TOKENS_KEY)` exige 32 bytes en base64.
  Errores tipados `CifradoError` (`codigo`): clave inválida, formato, versión, descifrado fallido.
- **Idempotencia**: `claveIdempotencia(proveedor, tipo, id)` → `proveedor:tipo:id` (escapado)
  para la unicidad de `webhook_evento`.
- **Referencia del pago (S1)**: `referenciaExterna(negocioId, turnoId)` → `"<negocioId>:<turnoId>"` y su inverso
  `parsearReferencia(ref)` (solo `<uuid>:<uuid>`, ids en minúscula; si no, `null`). Única fuente de verdad: el worker crea el
  link de pago con esa `external_reference` y la parsea del pago que consulta a MP.
- **Reconciliación de webhooks (S3)**: un webhook con los reintentos agotados no es final. `RECONCILIACION_PLAZO_MS` (72 h) y
  `esperaReprocesoMs(n)` (5 min, duplicando, tope 6 h = `RECONCILIACION_TOPE_ESPERA_MS`) fijan el backoff acotado con el que se lo
  vuelve a encolar antes de alertar.
- **Link de la seña (S1, S5)**: contrato compartido entre web (productor) y worker (consumidor) sin traer Redis ni BullMQ
  al paquete: `COLA_PAGOS = "pagos"`, `JOB_CREAR_LINK_SENA = "crear-link-sena"`, `PayloadCrearLinkSena` (Zod estricto:
  solo `negocioId` y `pagoId`, uuid), `opcionesJobLinkSena(pagoId)` (`jobId` estable por pago, 6 intentos, backoff exponencial
  de 2 s) y `encolarCrearLinkSena(cola, payload)` (valida y llama a `cola.add`; `cola` es cualquier objeto con `add`, p. ej. una
  `Queue` de BullMQ). `mensajeLinkSena({ monto, link })` arma "Para confirmarlo, aboná la seña de $3.000 acá: <link>".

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

### Info del negocio (`config.info`, Fase 5 · S8)

Lo que el bot de WhatsApp puede decir del negocio; se carga charlando con el asistente y el bot
nunca inventa lo que no esté acá. `info?` es **opcional** en `ConfigNegocio` (las configs guardadas
antes de la Fase 5 siguen siendo válidas; ausente = `infoVacia()`, usá `infoDe(config)` para leerla);
`configVacia()` no la incluye (equivale a `infoVacia()`; así la config que lee la base de un negocio nuevo sigue siendo igual a `configVacia()`). Dentro de `info`: `direccion?` (≤ 200), `comoLlegar?` (≤ 500),
`mediosDePago` (lista cerrada: `efectivo`, `debito`, `credito`, `transferencia`, `mercadopago`, `otro`;
sin repetidos; `otro` exige `otroMedioDePago` ≤ 80 y viceversa) y `datosUtiles` (hasta 30
`{ pregunta ≤ 200, respuesta ≤ 1000 }`, preguntas únicas). Sin caracteres de control; campos
desconocidos rechazados. `diffConfig` las informa al final (grupo `info`): dirección y cómo llegar
(se carga / se quita / de «a» a «b»), medios de pago (orden irrelevante) y datos útiles por pregunta.

## Bot de WhatsApp (Fase 5) (`bot/`)

Piezas puras y compartidas entre el agente (`packages/ai`), el worker y el cliente de WhatsApp.

- **`verificarFirmaMeta({ firmaHeader, cuerpoCrudo, secretoApp })`** (S4): valida
  `X-Hub-Signature-256: sha256=<hex>` ([doc de Meta](https://developers.facebook.com/docs/graph-api/webhooks/getting-started#validate-payloads)):
  HMAC-SHA256 sobre los **bytes crudos** del cuerpo (`Uint8Array | string`), no sobre el JSON
  re-serializado; comparación en tiempo constante. Devuelve `{ ok: true }` o
  `{ ok: false, motivo: "header_ausente" | "header_malformado" | "secreto_ausente" | "firma_invalida" }`
  y nunca lanza.
- **Ventana de 24 h** (S1): `ventanaAbierta({ ultimoMensajeClienteEn, ahora })` es `true` si pasaron
  menos de 24 h desde el último mensaje **entrante** del cliente (exactamente 24 h = cerrada; sin
  mensaje o fecha inválida = cerrada; se tolera hasta 5 min de desfase de reloj hacia el futuro).
  `tipoDeEnvio(...)` → `"texto_libre"` (dentro) o `"plantilla"` (fuera: solo plantillas aprobadas).
- **`normalizarTelefonoAR(valor)`**: celulares argentinos a E.164 `+549<área><número>`; acepta
  `+54 9 11 5555-0000`, `011 15 5555-0000`, `11 15 5555-0000`, `5491155550000` (`wa_id`),
  `541155550000`, `1155550000`; devuelve `{ ok: true, e164 }` o `{ ok: false, motivo: "telefono_invalido" }`.
  El cliente se identifica por este número dentro de cada negocio.
- **Tools del bot** (S3, S7): esquemas Zod estrictos y acotados, con errores en español, y tipos:
  `ConsultarDisponibilidadSchema { servicio (clave o nombre), profesional? | "cualquiera", desde (AAAA-MM-DD), hasta? (rango ≤ 31 días) }`,
  `ReservarTurnoSchema { servicio, profesional | "cualquiera", inicio (AAAA-MM-DDTHH:MM local), nombreCliente? }`,
  `ReprogramarTurnoSchema { turnoId?, nuevoInicio }`, `CancelarTurnoSchema { turnoId? }`,
  `ConsultarInfoSchema { tema? }`, `DerivarAPersonaSchema { motivo ≤ 300 }`; `TOOLS_BOT` las junta por
  nombre. Sin lógica de negocio: las ejecuta el worker, que valida permisos y negocio.

## Panel y alertas (Fase 6) (`panel/`)

Funciones puras (sin I/O ni reloj; `ahora` se inyecta). Los meses son `AAAA-MM` en la zona del
negocio: `[00:00 del 1, 00:00 del 1 siguiente)` en hora local, seguro con DST (`limitesDelMes`).
Un turno es de un mes por la fecha local de su `inicio`. «Ocupa agenda» = `reservado`,
`completado` o `ausente`.

- **`ingresosDelMes`** (S2): plata que el negocio se quedó: `completado` → precio completo (la seña ya
  está incluida); `ausente`/`cancelado` → solo la seña aprobada no reembolsada; `reservado` y
  `pendiente_sena` → 0. Devuelve `actual`, `anterior`, `variacion { absoluta, porcentaje }`
  (`porcentaje: null` si el mes anterior fue 0) y `senasRetenidas`. Enero compara con diciembre.
- **`turnosYOcupacion`**: conteo por estado y `ocupacion` = minutos de turnos que ocupan agenda /
  minutos abiertos (`minutosDisponiblesDelMes`: franjas por profesional, menos francos, feriados
  —salvo `atiendeFeriados`— y bloqueos; en tiempo real, un día de 23 h cuenta 23 h). Tope 1; `null`
  sin capacidad.
- **`ausentismo`**: `tasa = ausentes / (completados + ausentes)` (`null` sin turnos cerrados) y
  `plataPerdida` = suma del precio de los ausentes.
- **`masPedidos`**: top (3 por defecto) de días de la semana y horas de inicio en hora local;
  empates: lunes / hora más temprana primero.
- **`clientesNuevosVsRecurrentes`**: nuevo = su primer turno cae en el mes; recurrente = ya tenía.
  **`clientesQueDejaronDeVenir`**: ≥ 2 turnos y ninguno (ni futuro) en los últimos N días (60 por
  defecto; exactamente N días = dejó de venir), el más antiguo primero.
- **`PreferenciasAlertasSchema`** (S3, S6, S7): `celularDueno?` (se normaliza con
  `normalizarTelefonoAR`), `celularVerificado` (no puede ser `true` sin celular; cambiar el celular
  debe volver a pedir la verificación), `senaRecibida`, `turnoCancelado`, `algoAndaMal`,
  `resumenDiario { activo, hora = "08:00" }`, `resumenSemanal { activo, dia = "lun", hora = "09:00" }`.
  Todo activo por defecto **salvo el resumen semanal** (usa IA y no es «Recomendado»). Estricto,
  mensajes en español.
- **Recordatorio** (S8): `momentoRecordatorio(turnoInicio, zona, hora = "10:00")` = esa hora local del
  día anterior al día local del turno. `debeEnviarRecordatorio(...)` → `{ enviar, motivo, tipo? }`:
  antes del momento espera (`todavia_no`, con `cuando`); si el turno se reservó en o después del
  momento no se manda (`reservado_despues`: acaba de recibir la confirmación); si el momento pasó
  con el turno reservado antes (worker caído) se manda ya solo si faltan ≥ 3 h (`atrasado`), si no se
  salta (`demasiado_tarde`). Solo `reservado`. `tipo` sale de la ventana de 24 h:
  `texto_libre` dentro, `plantilla` fuera. Que se mande una sola vez lo garantiza el registro en la base.
- **`debeAutocompletar(turno, ahora)`** (S9): `reservado` con `fin + 48 h ≤ ahora` (exactamente 48 h =
  se completa); cualquier otro estado nunca.
