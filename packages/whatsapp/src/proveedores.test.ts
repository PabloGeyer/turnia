import { describe, expect, it, vi } from "vitest";
import { crearProveedorWhatsAppDesdeEnv } from "./proveedores.js";

describe("crearProveedorWhatsAppDesdeEnv", () => {
  it("sin credenciales → falso con advertencia", () => {
    const r = crearProveedorWhatsAppDesdeEnv({});
    expect(r.modo).toBe("falso");
    expect(r.proveedor.modo).toBe("falso");
    expect(r.advertencias[0]).toMatch(/WA_APP_ID y WA_APP_SECRET/);
  });

  it("solo una de las dos (o en blanco) → falso", () => {
    expect(crearProveedorWhatsAppDesdeEnv({ WA_APP_ID: "1" }).modo).toBe("falso");
    expect(crearProveedorWhatsAppDesdeEnv({ WA_APP_SECRET: "s" }).modo).toBe("falso");
    expect(crearProveedorWhatsAppDesdeEnv({ WA_APP_ID: "1", WA_APP_SECRET: "  " }).modo).toBe(
      "falso",
    );
  });

  it("ambas → real, sin advertencias, y no filtra el secret", () => {
    const r = crearProveedorWhatsAppDesdeEnv({ WA_APP_ID: "1", WA_APP_SECRET: "sec-123" });
    expect(r.modo).toBe("real");
    expect(r.proveedor.modo).toBe("real");
    expect(r.advertencias).toEqual([]);
  });

  it("WA_GRAPH_VERSION se usa en la URL; inválida → default con advertencia", async () => {
    const fetchMock = vi.fn(
      async (_u: string | URL | Request) =>
        new Response(JSON.stringify({ success: true }), { status: 200 }),
    );
    const f = fetchMock as unknown as typeof fetch;
    const ok = crearProveedorWhatsAppDesdeEnv(
      { WA_APP_ID: "1", WA_APP_SECRET: "s", WA_GRAPH_VERSION: "v30.1" },
      { fetch: f },
    );
    await ok.proveedor.suscribirApp({ accessToken: "t", wabaId: "9" });
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe(
      "https://graph.facebook.com/v30.1/9/subscribed_apps",
    );

    const mal = crearProveedorWhatsAppDesdeEnv(
      { WA_APP_ID: "1", WA_APP_SECRET: "s", WA_GRAPH_VERSION: "../x" },
      { fetch: f },
    );
    expect(mal.advertencias[0]).toMatch(/WA_GRAPH_VERSION/);
    await mal.proveedor.suscribirApp({ accessToken: "t", wabaId: "9" });
    expect(String(fetchMock.mock.calls[1]?.[0])).toBe(
      "https://graph.facebook.com/v23.0/9/subscribed_apps",
    );
  });
});
