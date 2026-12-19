# @turnia/worker

Proceso BullMQ de Turnia. Se conecta a Redis, ejecuta los workers de las colas
(hoy solo la cola de ejemplo `ejemplo`, que devuelve `{ recibido: mensaje }`) y
expone un healthcheck HTTP.

## Variables de entorno

| Variable | Descripción | Por defecto |
|---|---|---|
| `REDIS_URL` | URL de Redis. Obligatoria en producción. | `redis://localhost:6379` (fuera de producción) |
| `WORKER_HEALTH_PORT` | Puerto del healthcheck (entero 1-65535). | `3001` |

## Healthcheck

`GET /health` → `200 {"status":"ok","redis":"ok"}` si Redis responde a PING;
`503 {"status":"error","redis":"down"}` si no. Cualquier otra ruta → `404`.

## Ejecutar en local

```bash
docker compose up -d redis
pnpm --filter @turnia/worker dev
curl localhost:3001/health
```

Se detiene con SIGTERM/SIGINT (cierra worker, servidor de health y Redis).

## Tests

Requieren Redis (`docker compose up -d redis`).

```bash
pnpm --filter @turnia/worker test
```
