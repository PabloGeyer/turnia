import { normalizarTelefonoAR, VENTANA_SERVICIO_MS, ventanaAbierta } from "@turnia/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { validarTelefonoE164 } from "./clientes.js";
import { VENTANA_MENSAJES_MS } from "./conversaciones.js";
import { crearEntorno, type Entorno } from "./test-harness.js";

// Fase 5 · integración: las reglas que db comparte con core (ventana de 24 h, teléfono E.164) no pueden divergir.

let env: Entorno;
beforeAll(async () => {
  env = await crearEntorno();
});
afterAll(async () => {
  await env.cerrar();
});

describe("ventana de 24 h", () => {
  it("db usa la constante de core (24 h) y el borde es el mismo", () => {
    expect(VENTANA_MENSAJES_MS).toBe(VENTANA_SERVICIO_MS);
    expect(VENTANA_SERVICIO_MS).toBe(24 * 3_600_000);
    const t0 = new Date("2030-01-01T12:00:00Z");
    expect(
      ventanaAbierta({
        ultimoMensajeClienteEn: t0,
        ahora: new Date(t0.getTime() + VENTANA_MENSAJES_MS - 1),
      }),
    ).toBe(true);
    expect(
      ventanaAbierta({
        ultimoMensajeClienteEn: t0,
        ahora: new Date(t0.getTime() + VENTANA_MENSAJES_MS),
      }),
    ).toBe(false);
  });
});

describe("teléfono E.164", () => {
  const ENTRADAS = [
    "+5491155550000",
    "+54 9 11 5555-0000",
    "011 15 5555-0000",
    "1155550000",
    "541155550000",
    "+54 351 555 0000",
    "+14155550123",
    "+5491",
    "abc",
    "",
    "+0123456789",
    "+549115555000012345",
  ];
  it("lo que normalizarTelefonoAR acepta es lo que valida db, con el mismo resultado", () => {
    for (const e of ENTRADAS) {
      const ar = normalizarTelefonoAR(e);
      if (ar.ok) expect(validarTelefonoE164(e), e).toBe(ar.e164);
    }
  });
  it("lo que valida db cumple el CHECK de la base y lo que rechaza no se puede insertar", async () => {
    const t = await env.crearTenant();
    for (const e of ENTRADAS) {
      const v = validarTelefonoE164(e);
      const insertar = env.q(
        "insert into cliente (negocio_id, telefono) values ($1, $2) on conflict do nothing",
        [t.negocioId, v ?? e],
      );
      if (v !== null) await expect(insertar, e).resolves.toBeDefined();
      else
        await expect(insertar, e).rejects.toMatchObject({ constraint: "cliente_telefono_check" });
    }
  });
});

describe("teléfono: normalización de core al crear clientes", () => {
  it("el wa_id sin «+» y la forma local dan el mismo cliente", async () => {
    const { obtenerOCrearCliente } = await import("./clientes.js");
    const t = await env.crearTenant();
    const ahora = new Date("2030-01-01T12:00:00Z");
    const a = await obtenerOCrearCliente(env.workerDb, {
      negocioId: t.negocioId,
      telefono: "5491155550000",
      ahora,
    });
    const b = await obtenerOCrearCliente(env.workerDb, {
      negocioId: t.negocioId,
      telefono: "011 15 5555-0000",
      ahora,
    });
    expect(a.cliente.telefono).toBe("+5491155550000");
    expect(b.cliente.id).toBe(a.cliente.id);
    expect(b.creado).toBe(false);
  });
});
