# Turnia

> Automatizá tu negocio charlando. Contale a un asistente de IA cómo trabajás y tu negocio queda funcionando solo: turnos, cobros, atención por WhatsApp, estadísticas y alertas.

## ¿Qué es?

Turnia es una plataforma web para que cualquier negocio de servicios (peluquerías, consultorios, gimnasios, academias, canchas, profesores particulares) automatice su día a día **sin saber nada de tecnología**.

El comerciante no completa formularios ni aprende a usar un sistema: **le cuenta a un asistente de IA cómo trabaja su negocio**, escribiendo o con audios. El asistente le hace las preguntas que faltan, arma la configuración y, desde ese momento, el negocio funciona solo: sus clientes sacan turno por WhatsApp, pagan la seña, reciben recordatorios y, si corresponde, se les cobran las cuotas.

## Los tres niveles de usuarios

```
🏢 Turnia: la plataforma
 │
 ├──► 🧑‍💼 Comerciantes (clientes de Turnia)
 │       Crean sus negocios y hablan con el 🤖 Asistente de Turnia.
 │
 └──────► 👥 Clientes finales (clientes de cada negocio)
             Le escriben al WhatsApp del negocio y les responde
             💬 el Bot del negocio, en nombre de ese negocio.
```

El cliente final nunca ve Turnia: siente que habla con la peluquería o el consultorio (**marca blanca**).

## Los dos agentes de IA

| | 🤖 Asistente de Turnia | 💬 Bot del negocio |
|---|---|---|
| **De quién es** | De la plataforma | De cada negocio |
| **Con quién habla** | Con el comerciante | Con los clientes del negocio |
| **Dónde** | Dentro de la aplicación (y por WhatsApp) | En el WhatsApp de cada negocio |
| **Habla en nombre de** | Turnia | El negocio |
| **Para qué** | Configurar, asesorar, explicar, mostrar números y hacer cambios | Dar turnos, cobrar, recordar, responder consultas y derivar a una persona |
| **Cuántos hay** | Uno, para todos los comerciantes | Uno por negocio |

### Asistente de Turnia (para el comerciante)

- **Configura el negocio charlando**: "tengo una peluquería, somos dos, trabajamos de martes a sábado…".
- **Ayuda a usar la aplicación** y, en vez de explicar dónde tocar, ofrece hacerlo: *"Listo, bloqueé los feriados. ¿Aviso a los que tenían turno?"*.
- **Sugiere más automatizaciones**: *"Tenés 14 clientes que no vienen hace dos meses. ¿Les mando un mensaje ofreciendo turno?"*.
- **Responde sobre los números**: "¿cuánto facturé este mes?", "¿quién me debe?".
- **Hace cambios**: "subí todo un 10%", "agregá el servicio de alisado, 2 h, $35.000".

### Bot del negocio (para los clientes finales)

```
Cliente: hola! tenés turno para el viernes?
Bot:     ¡Hola! El viernes tengo 11:00, 15:30 y 17:00. ¿Qué te querés hacer?
Cliente: corte y barba, a la tarde
Bot:     Perfecto, corte + barba (45 min, $10.000). ¿Te reservo el de las 15:30?
Cliente: dale
Bot:     Para confirmarlo, aboná la seña de $3.000 acá: [link de Mercado Pago]
Bot:     ✅ Listo, viernes 15:30. Te aviso el jueves para recordártelo.
```

- Da, reprograma y cancela turnos.
- Cobra señas y cuotas con links de Mercado Pago.
- Manda recordatorios y pide confirmar asistencia.
- Reclama cuotas atrasadas y recupera clientes que dejaron de venir.
- Responde consultas (precios, horarios, dirección, medios de pago).
- Deriva a una persona cuando no sabe algo o el cliente lo pide.

### La regla de oro: la IA habla, las reglas actúan

Los agentes **entienden y conversan** con IA, pero **ejecutan** a través de motores con reglas fijas. El bot solo puede ofrecer horarios libres, cobrar los precios configurados y aplicar las reglas de seña del negocio. No puede inventar descuentos ni turnos.

- Toda configuración generada por IA se **valida contra un esquema** estricto.
- Todo cambio que involucre plata o reglas requiere **confirmación explícita** del comerciante.
- Si falta un dato, el agente **pregunta; no inventa**.

## Configuración charlando

El asistente convierte la conversación en una configuración estructurada:

```json
{
  "rubro": "barberia",
  "bloques": { "turnos": true, "cuotas": false, "atencion": true },
  "profesionales": 2,
  "horarios": { "dias": ["mar", "mie", "jue", "vie", "sab"], "desde": "10:00", "hasta": "20:00" },
  "servicios": [
    { "nombre": "Corte", "duracion_min": 30, "precio": 7000 },
    { "nombre": "Barba", "duracion_min": 20, "precio": 4000 },
    { "nombre": "Corte + barba", "duracion_min": 45, "precio": 10000 }
  ],
  "sena": { "monto": 3000, "reembolsable_hasta_horas": 24 },
  "recordatorios": ["dia_anterior"]
}
```

## Bloques de automatización

"Para cualquier negocio" significa que la plataforma tiene un conjunto de **bloques** y el asistente elige y configura los que cada negocio necesita.

| Bloque | Qué automatiza | Ejemplos |
|---|---|---|
| 📅 **Turnos** | Reservas, seña, recordatorios, cancelaciones | Peluquería, consultorio, cancha |
| 💳 **Cuotas** | Cobro mensual, link de pago, reclamo de atrasos | Gimnasio, academia, club |
| 💬 **Atención** | Respuestas por WhatsApp las 24 h | Todos |
| 📊 **Panel** | Estadísticas, cobros, deudores | Todos |
| 🛒 **Pedidos** *(futuro)* | Tomar pedidos y cobrarlos | Rotisería, panadería |

Sumar un rubro nuevo es crear una **plantilla**, no programar otra aplicación.

## Varios negocios en una cuenta

Un mismo comerciante puede tener varios negocios (por ejemplo, una peluquería y un consultorio) y pasar de uno a otro con un selector. Cada negocio es independiente: su configuración, sus clientes, su número de WhatsApp, su bot, su cuenta de Mercado Pago y sus estadísticas. Además, hay una vista general con lo importante de todos.

## Estadísticas

Pocas métricas, pensadas para decidir:

- Ingresos del mes, comparados con el mes anterior.
- Turnos y ocupación de la agenda.
- Ausentismo (turnos a los que no vinieron).
- Días y horarios más pedidos.
- Clientes nuevos vs. recurrentes, y clientes que dejaron de venir.
- Deudores y plata recuperada (negocios con cuotas).

La IA además **interpreta** los números: *"Este mes faltaron 9 personas ($63.000 perdidos). ¿Querés subir la seña?"*.

## Alertas

Por WhatsApp, cada una activable o desactivable:

- **En el momento**: seña recibida, turno cancelado, cuotas vencidas.
- **Resumen diario**: los turnos del día.
- **Resumen semanal**: ingresos, ausentismo y una recomendación.
- **Algo anda mal**: WhatsApp desconectado, pagos rechazados.

## Privacidad

- Los datos de cada negocio están aislados (arquitectura **multi-tenant**).
- Los rubros de salud (psicología, consultorios) activan un **modo discreto**: recordatorios sin detalles y protección reforzada, en línea con la Ley 25.326 de Protección de Datos Personales.
- Los pagos van **directo a la cuenta de Mercado Pago del comerciante**; Turnia nunca maneja ese dinero.

## Arquitectura

```
1. Configuración   Comerciante ── chat / audios ──► Asistente de Turnia ──► Configuración (JSON validado)
                                                                                  │
2. Operación       Motores de turnos y cuotas  ◄──────────────────────────────────┘
                           │
3. Atención        Cliente final ◄── WhatsApp ──► Bot del negocio (usa la configuración)
                           │
                   Mercado Pago (señas y cuotas) ──► Panel, estadísticas y alertas
```

### Modelo de datos (resumen)

```
Usuario ──┬── Negocio ──┬── Configuración
          │             ├── Servicios y horarios
          │             ├── Clientes
          │             ├── Turnos / cuotas / pagos
          │             └── Conexiones (WhatsApp, Mercado Pago)
          └── Negocio ──┴── ...
```

Todo cuelga del **negocio**, no del usuario. Esto permite varios negocios por cuenta y, más adelante, varios usuarios por negocio (por ejemplo, dos barberos o una secretaria).

## Modelo de negocio

SaaS **B2B2C**: Turnia le cobra al comerciante una suscripción mensual **por negocio**; el comerciante cobra a sus clientes por Mercado Pago, directo a su cuenta.

## Despliegue

Imágenes Docker de `web` y `worker`, `docker-compose.prod.yml` para Coolify (Postgres y Redis administrados aparte), bootstrap de roles de Postgres y validación del entorno al arrancar: manual paso a paso en [`docs/DEPLOY.md`](docs/DEPLOY.md).

## Hoja de ruta

- [ ] **Etapa 1 (MVP):** cuentas con varios negocios, asistente de configuración, bloque de turnos con seña, bot de WhatsApp, panel con ingresos y turnos, alertas de pagos y cancelaciones.
- [ ] **Etapa 2:** bloque de cuotas y cobranza automática, resúmenes diario y semanal, estadísticas completas.
- [ ] **Etapa 3:** recomendaciones de la IA, preguntas al asistente sobre las estadísticas, varios usuarios por negocio.
- [ ] **Etapa 4:** pedidos, facturación electrónica con ARCA y nuevos bloques según lo que pidan los clientes.

**Estrategia de lanzamiento:** la plataforma es general por dentro, pero sale específica por fuera, empezando por un solo rubro y sumando rubros a medida que el anterior funciona.

## Stack propuesto

| Pieza | Tecnología |
|---|---|
| Backend y frontend | TypeScript (Node.js + Next.js) |
| Base de datos | PostgreSQL |
| Colas y tareas programadas | Redis + BullMQ |
| IA | API de modelos de lenguaje (Claude / OpenAI) con salidas estructuradas |
| Mensajería | WhatsApp Business Platform (Cloud API) |
| Pagos | Mercado Pago (Checkout Pro, suscripciones y webhooks) |
| Despliegue | Docker; Railway / Fly.io para empezar |

---

© 2026 Pablo Geyer. Todos los derechos reservados.
