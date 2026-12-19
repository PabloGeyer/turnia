import { createServer, type Server, type ServerResponse } from "node:http";

export interface HealthOptions {
  checkRedis: () => Promise<void>;
  /** Max time to wait for checkRedis before answering 503. Default 2000 ms. */
  timeoutMs?: number;
}

function send(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

export function createHealthServer({ checkRedis, timeoutMs = 2000 }: HealthOptions): Server {
  return createServer((req, res) => {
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
