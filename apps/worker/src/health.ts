import { createServer, type Server, type ServerResponse } from "node:http";

export interface HealthOptions {
  checkRedis: () => Promise<void>;
}

function send(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

export function createHealthServer({ checkRedis }: HealthOptions): Server {
  return createServer((req, res) => {
    if (req.method !== "GET" || req.url !== "/health") {
      send(res, 404, { status: "not_found" });
      return;
    }
    checkRedis().then(
      () => send(res, 200, { status: "ok", redis: "ok" }),
      () => send(res, 503, { status: "error", redis: "down" }),
    );
  });
}
