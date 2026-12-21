import { describe, expect, it } from "vitest";
import { crearProveedorPagosFalso } from "./falso.js";
import { crearProveedorPagosDesdeEnv } from "./proveedores.js";

const base = {
  accessToken: "t",
  turnoId: "t-1",
  negocioNombre: "N",
  servicio: "Corte",
  monto: 3000,
  venceAt: new Date("2026-01-10T15:30:00Z"),
  notificationUrl: "https://app.test/wh",
  externalReference: "turno:t-1",
  idempotencyKey: "k1",
};

describe("proveedor falso", () => {
  it("se declara falso y no pega a la red", async () => {
    const f = crearProveedorPagosFalso();
    expect(f.modo).toBe("falso");
    const t = await f.intercambiarCodigo({ code: "x", redirectUri: "https://a/cb" });
    expect(t.accessToken).toBeTruthy();
    expect((await f.refrescarToken({ refreshToken: t.refreshToken })).mpUserId).toBe("falso-user");
    await expect(
      f.intercambiarCodigo({ code: "invalido", redirectUri: "https://a/cb" }),
    ).rejects.toMatchObject({ codigo: "rechazado" });
    await expect(f.refrescarToken({ refreshToken: "zzz" })).rejects.toMatchObject({
      codigo: "token_invalido",
    });
  });

  it("el link resuelve y es idempotente por clave", async () => {
    const f = crearProveedorPagosFalso();
    const a = await f.crearLinkDePago(base);
    const b = await f.crearLinkDePago(base);
    expect(a).toEqual(b);
    expect(a.url).toContain(a.preferenciaId);
    expect(f.links).toHaveLength(1);
  });

  it("pago aprobado, rechazado y tardío", async () => {
    const f = crearProveedorPagosFalso();
    const l1 = await f.crearLinkDePago(base);
    const ok = f.simularPago(l1.preferenciaId);
    const p = await f.consultarPago({ accessToken: "t", paymentId: ok });
    expect(p).toMatchObject({ estado: "aprobado", monto: 3000, externalReference: "turno:t-1" });
    expect(p.fechaAprobacion).toBeInstanceOf(Date);

    const l2 = await f.crearLinkDePago({ ...base, idempotencyKey: "k2" });
    const rej = f.simularPago(l2.preferenciaId, { estado: "rechazado" });
    expect(await f.consultarPago({ accessToken: "t", paymentId: rej })).toMatchObject({
      estado: "rechazado",
      fechaAprobacion: null,
    });

    const tarde = new Date("2026-01-10T16:00:00Z");
    const late = f.simularPago(l2.preferenciaId, { fechaAprobacion: tarde });
    expect((await f.consultarPago({ accessToken: "t", paymentId: late })).fechaAprobacion).toEqual(
      tarde,
    );
  });

  it("pago inexistente → no_encontrado", async () => {
    const f = crearProveedorPagosFalso();
    await expect(f.consultarPago({ accessToken: "t", paymentId: "nada" })).rejects.toMatchObject({
      codigo: "no_encontrado",
    });
  });

  it("reembolsa un pago aprobado una sola vez; idempotente por clave", async () => {
    const f = crearProveedorPagosFalso();
    const l = await f.crearLinkDePago(base);
    const id = f.simularPago(l.preferenciaId);
    const r = await f.reembolsar({ accessToken: "t", paymentId: id, idempotencyKey: "r1" });
    expect(r.estado).toBe("aprobado");
    expect(await f.reembolsar({ accessToken: "t", paymentId: id, idempotencyKey: "r1" })).toEqual(
      r,
    );
    expect((await f.consultarPago({ accessToken: "t", paymentId: id })).estado).toBe("reembolsado");
    await expect(
      f.reembolsar({ accessToken: "t", paymentId: id, idempotencyKey: "r2" }),
    ).rejects.toMatchObject({ codigo: "rechazado" });
    expect(f.reembolsos).toHaveLength(1);
  });

  it("los reembolsos fallan a pedido y no cambian el pago", async () => {
    const f = crearProveedorPagosFalso();
    const l = await f.crearLinkDePago(base);
    const id = f.simularPago(l.preferenciaId);
    f.fallarReembolsos(true);
    await expect(
      f.reembolsar({ accessToken: "t", paymentId: id, idempotencyKey: "r1" }),
    ).rejects.toMatchObject({ codigo: "rechazado" });
    expect((await f.consultarPago({ accessToken: "t", paymentId: id })).estado).toBe("aprobado");
    f.fallarReembolsos(false);
    await expect(
      f.reembolsar({ accessToken: "t", paymentId: id, idempotencyKey: "r1" }),
    ).resolves.toMatchObject({ estado: "aprobado" });
  });

  it("no reembolsa pagos no aprobados", async () => {
    const f = crearProveedorPagosFalso();
    const l = await f.crearLinkDePago(base);
    const id = f.simularPago(l.preferenciaId, { estado: "rechazado" });
    await expect(
      f.reembolsar({ accessToken: "t", paymentId: id, idempotencyKey: "r" }),
    ).rejects.toMatchObject({ codigo: "rechazado" });
  });
});

describe("crearProveedorPagosDesdeEnv", () => {
  it("sin credenciales: falso con advertencia explícita (S10)", () => {
    const p = crearProveedorPagosDesdeEnv({});
    expect(p.modo).toBe("falso");
    expect(p.proveedor.modo).toBe("falso");
    expect(p.advertencias.join(" ")).toContain("MP_CLIENT_ID");
    expect(p.advertencias.join(" ")).toContain("MP_CLIENT_SECRET");
  });

  it("solo uno de los dos o en blanco: sigue falso", () => {
    expect(crearProveedorPagosDesdeEnv({ MP_CLIENT_ID: "a" }).modo).toBe("falso");
    expect(crearProveedorPagosDesdeEnv({ MP_CLIENT_ID: "a", MP_CLIENT_SECRET: "  " }).modo).toBe(
      "falso",
    );
  });

  it("con ambos: real, sin advertencias ni secretos", () => {
    const p = crearProveedorPagosDesdeEnv({ MP_CLIENT_ID: "a", MP_CLIENT_SECRET: "sec-b" });
    expect(p.modo).toBe("real");
    expect(p.proveedor.nombre).toBe("mercadopago");
    expect(p.proveedor.modo).toBe("real");
    expect(p.advertencias).toEqual([]);
  });
});
