import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";

export interface HealthOptions {
  checkRedis: () => Promise<void>;
  /** Max time to wait for checkRedis before answering 503. Default 2000 ms. */
  timeoutMs?: number;
  /** Public `POST /webhooks/mercadopago` handler; without it that route is a 404. `/health` stays unauthenticated. */
  webhook?: (req: IncomingMessage, res: ServerResponse) => Promise<void>;
  /** Public `GET`/`POST /webhooks/whatsapp` handlers (handshake + deliveries); without them that route is a 404. */
  whatsapp?: {
    verificar: (req: IncomingMessage, res: ServerResponse) => Promise<void>;
    recibir: (req: IncomingMessage, res: ServerResponse) => Promise<void>;
  };
}

const WEBHOOK_PATH = "/webhooks/mercadopago";
const WHATSAPP_PATH = "/webhooks/whatsapp";

function send(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

export function createHealthServer({
  checkRedis,
  timeoutMs = 2000,
  webhook,
  whatsapp,
}: HealthOptions): Server {
  return createServer((req, res) => {
    if (whatsapp && req.url?.split("?")[0] === WHATSAPP_PATH) {
      const manejador =
        req.method === "GET" ? whatsapp.verificar : req.method === "POST" ? whatsapp.recibir : null;
      if (manejador) {
        manejador(req, res).catch(() => {
          if (!res.headersSent) send(res, 500, { status: "error" });
          else res.destroy();
        });
        return;
      }
    }
    if (webhook && req.method === "POST" && req.url?.split("?")[0] === WEBHOOK_PATH) {
      webhook(req, res).catch(() => {
        if (!res.headersSent) send(res, 500, { status: "error" });
        else res.destroy();
      });
      return;
    }
    if (req.method !== "GET" || req.url !== "/health") {
      send(res, 404, { status: "not_found" });
      return;
    }
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("health check timed out")), timeoutMs);
    });
    // Swallow a late rejection of checkRedis after the timeout already won.
    const check = checkRedis();
    check.catch(() => {});
    Promise.race([check, timeout])
      .then(
        () => send(res, 200, { status: "ok", redis: "ok" }),
        () => send(res, 503, { status: "error", redis: "down" }),
      )
      .finally(() => clearTimeout(timer));
  });
}
