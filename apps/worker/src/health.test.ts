import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { createHealthServer } from "./health.js";

let close: (() => Promise<void>) | undefined;

afterEach(async () => {
  await close?.();
  close = undefined;
});

async function start(checkRedis: () => Promise<void>, timeoutMs = 2000): Promise<string> {
  const server = createHealthServer({ checkRedis, timeoutMs });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  close = () => new Promise((resolve) => server.close(() => resolve()));
  const { port } = server.address() as AddressInfo;
  return `http://127.0.0.1:${port}`;
}

describe("GET /health", () => {
  it("responde 200 cuando Redis contesta", async () => {
    const base = await start(async () => {});

    const res = await fetch(`${base}/health`);

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/json");
    expect(await res.json()).toEqual({ status: "ok", redis: "ok" });
  });

  it("responde 503 sin filtrar el error cuando Redis no contesta", async () => {
    const base = await start(async () => {
      throw new Error("connect ECONNREFUSED 10.0.0.5:6379");
    });

    const res = await fetch(`${base}/health`);

    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ status: "error", redis: "down" });
  });

  it("responde 503 si checkRedis no resuelve dentro del timeout", async () => {
    const base = await start(() => new Promise<void>(() => {}), 100);

    const inicio = Date.now();
    const res = await fetch(`${base}/health`);

    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ status: "error", redis: "down" });
    expect(Date.now() - inicio).toBeLessThan(1500);
  });

  it("responde 404 en cualquier otra ruta o método", async () => {
    const base = await start(async () => {});

    expect((await fetch(`${base}/`)).status).toBe(404);
    expect((await fetch(`${base}/health`, { method: "POST" })).status).toBe(404);
  });
});
