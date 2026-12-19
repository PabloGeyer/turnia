# @turnia/worker

Proceso BullMQ de Turnia. Se conecta a Redis, ejecuta los workers de las colas
(hoy solo la cola de ejemplo `ejemplo`, que devuelve `{ recibido: mensaje }`) y
expone un healthcheck HTTP.

## Variables de entorno

| Variable | Descripción | Por defecto |
|---|---|---|
| `REDIS_URL` | URL de Redis. Obligatoria en producción. | `redis://localhost:6379` (fuera de producción) |
| `WORKER_HEALTH_PORT` | Puerto del healthcheck (entero 1-65535). | `3001` |
| `WORKER_HEALTH_HOST` | Interfaz donde escucha el healthcheck. `0.0.0.0` sirve para contenedores; usa `127.0.0.1` para exponerlo solo en local. | `0.0.0.0` |

## Healthcheck

`GET /health` → `200 {"status":"ok","redis":"ok"}` si Redis responde a PING;
`503 {"status":"error","redis":"down"}` si no. Si Redis no contesta en 2 s (o está caído), responde `503` sin esperar: el ping usa una conexión dedicada que falla rápido y no acumula comandos. Cualquier otra ruta → `404`.

## Ejecutar en local

```bash
docker compose up -d redis
pnpm --filter @turnia/worker dev
curl localhost:3001/health
```

Se detiene con SIGTERM/SIGINT (cierra worker, servidor de health y Redis, salida 0). Si el cierre ordenado no termina en 10 s (por ejemplo Redis caído), fuerza el cierre y sale con código 1.

## Tests

Requieren Redis (`docker compose up -d redis`).

```bash
pnpm --filter @turnia/worker test
```
