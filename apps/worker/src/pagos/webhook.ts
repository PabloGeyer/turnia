import { createHash } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { claveIdempotencia, verificarFirmaMP } from "@turnia/core";
import { z } from "zod";

export const WEBHOOK_PATH = "/webhooks/mercadopago";
export const WEBHOOK_MAX_BYTES_POR_DEFECTO = 64 * 1024;

/** What travels to the queue: only ids. Nothing else of the body is ever trusted (the payment is queried to MP). */
export interface EventoPago {
  /** Idempotency key of this delivery (also the BullMQ jobId and `webhook_evento.evento_id`). */
  eventoId: string;
  /** Mercado Pago payment id. */
  paymentId: string;
  /** Seller's MP user id from the body: only used to pick which account's token to query with. */
  userId: string | null;
  /**
   * Pass number: 0 for the first delivery; a redelivery of an event whose retries were exhausted
   * (or a reconciliation pass) uses 1, 2… so its job is not collapsed with the failed one.
   */
  intento: number;
}

export type LogPagos = (evento: string, datos?: Record<string, unknown>) => void;

export interface WebhookDeps {
  /** `MP_WEBHOOK_SECRET`. Without it the endpoint fails closed (503). */
  secret: string | undefined;
  /** Now in ms epoch (injected for the anti-replay tolerance). */
  ahora: () => number;
  /** Records the delivery (`registrarWebhookEvento`, with the ids needed to reprocess it later). */
  registrar: (
    evento: EventoPago,
  ) => Promise<{ nuevo: boolean; procesado: boolean; intento?: number }>;
  encolar: (evento: EventoPago) => Promise<void>;
  maxBytes?: number;
  log?: LogPagos;
}

/**
 * Idempotency key of a delivery: `claveIdempotencia("mercadopago", "payment", "<data.id>/<x-request-id>/<user_id>")`
 * hashed, because `webhook_evento.evento_id` only accepts `[A-Za-z0-9_-]{1,64}` and BullMQ ids cannot
 * contain `:`. The signed `x-request-id` separates distinct notifications of the same payment
 * (created → updated) while MP's redeliveries collapse. The body's `user_id` is NOT covered by the
 * signature, so it is part of the key: a captured request replayed with another `user_id` becomes
 * another (harmless) event and can never close the real one.
 */
export function eventoIdDe(dataId: string, requestId: string, userId: string | null): string {
  return createHash("sha256")
    .update(claveIdempotencia("mercadopago", "payment", `${dataId}/${requestId}/${userId ?? "-"}`))
    .digest("hex");
}

const IdMp = z
  .union([z.string(), z.number().int().nonnegative()])
  .transform(String)
  .pipe(z.string().regex(/^[A-Za-z0-9_-]{1,64}$/));

const Texto = z.string().max(64);

const Cuerpo = z.object({
  type: Texto.optional(),
  topic: Texto.optional(),
  data: z.object({ id: IdMp.optional() }).optional(),
  user_id: z.union([z.string(), z.number()]).optional(),
});

const UserId = z
  .union([z.string(), z.number()])
  .transform(String)
  .pipe(z.string().regex(/^[0-9]{1,20}$/));

function responder(res: ServerResponse, status: number, body: unknown, cerrar = false): void {
  res.writeHead(status, {
    "content-type": "application/json",
    ...(cerrar ? { connection: "close" } : {}),
  });
  res.end(JSON.stringify(body));
}

type Lectura = { ok: true; texto: string } | { ok: false };

async function leerCuerpo(req: IncomingMessage, maxBytes: number): Promise<Lectura> {
  const declarado = Number(req.headers["content-length"]);
  if (Number.isFinite(declarado) && declarado > maxBytes) return { ok: false };
  const trozos: Buffer[] = [];
  let total = 0;
  for await (const trozo of req) {
    const b = trozo as Buffer;
    total += b.length;
    if (total > maxBytes) return { ok: false };
    trozos.push(b);
  }
  return { ok: true, texto: Buffer.concat(trozos).toString("utf8") };
}

function cabecera(req: IncomingMessage, nombre: string): string | undefined {
  const v = req.headers[nombre];
  return typeof v === "string" ? v : undefined;
}

/**
 * `POST /webhooks/mercadopago`: raw body with a size cap → JSON + Zod shape → `x-signature` /
 * `x-request-id` verified with the webhook secret (401 without details) → record the delivery
 * idempotently → enqueue → 200. A failure to record or enqueue is a 500 so MP redelivers.
 */
export function crearManejadorWebhook(
  deps: WebhookDeps,
): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  const maxBytes = deps.maxBytes ?? WEBHOOK_MAX_BYTES_POR_DEFECTO;
  const log: LogPagos = deps.log ?? (() => {});
  return async (req, res) => {
    const rechazar = (status: number, estado: string, motivo: string, cerrar = false) => {
      log("pago.webhook_rechazado", { motivo });
      responder(res, status, { status: estado }, cerrar);
      if (cerrar) res.on("finish", () => req.destroy());
    };
    if (!deps.secret) {
      rechazar(503, "unavailable", "sin_secreto", true);
      return;
    }
    const lectura = await leerCuerpo(req, maxBytes);
    if (!lectura.ok) {
      rechazar(413, "payload_too_large", "cuerpo_grande", true);
      return;
    }
    let json: unknown;
    try {
      json = JSON.parse(lectura.texto);
    } catch {
      rechazar(400, "bad_request", "json_invalido");
      return;
    }
    const cuerpo = Cuerpo.safeParse(json);
    const query = new URL(req.url ?? "/", "http://localhost").searchParams;
    const queryId = query.get("data.id");
    const dataId = IdMp.safeParse(queryId ?? cuerpo.data?.data?.id);
    const tipo = query.get("type") ?? query.get("topic") ?? cuerpo.data?.type ?? cuerpo.data?.topic;
    if (!cuerpo.success || !dataId.success || !tipo || tipo.length > 64) {
      rechazar(400, "bad_request", "forma_invalida");
      return;
    }
    const requestId = cabecera(req, "x-request-id");
    const firma = verificarFirmaMP({
      xSignature: cabecera(req, "x-signature"),
      xRequestId: requestId,
      dataId: dataId.data,
      secreto: deps.secret,
      ahora: deps.ahora(),
    });
    if (!requestId || !firma.ok) {
      rechazar(401, "unauthorized", firma.ok ? "sin_request_id" : firma.motivo);
      return;
    }
    if (tipo !== "payment") {
      responder(res, 200, { status: "ok" });
      return;
    }
    const userId = UserId.safeParse(cuerpo.data.user_id);
    const userIdValido = userId.success ? userId.data : null;
    const evento: EventoPago = {
      eventoId: eventoIdDe(dataId.data, requestId, userIdValido),
      paymentId: dataId.data,
      userId: userIdValido,
      intento: 0,
    };
    try {
      const registro = await deps.registrar(evento);
      if (!registro.nuevo && registro.procesado) {
        responder(res, 200, { status: "ok" });
        return;
      }
      // Not new but not processed: the first attempt never finished (the jobId collapses
      // duplicates) or its retries were exhausted (`intento` > 0: a new pass is enqueued).
      await deps.encolar({ ...evento, intento: registro.intento ?? 0 });
    } catch {
      log("pago.webhook_error", { etapa: "registrar_o_encolar" });
      responder(res, 500, { status: "error" });
      return;
    }
    responder(res, 200, { status: "ok" });
  };
}
