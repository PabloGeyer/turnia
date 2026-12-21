import { randomBytes, randomUUID } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { esperaReprocesoMs, RECONCILIACION_PLAZO_MS } from "@turnia/core";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { getDatabaseUrl } from "./client.js";
import {
  cerrarWebhookEvento,
  marcarWebhookFallido,
  PagoError,
  reclamarWebhooksFallidos,
  registrarWebhookEvento,
} from "./pagos.js";
import * as schema from "./schema.js";
import { tolerateForcedTermination } from "./test-utils.js";

// Un webhook cuyos reintentos se agotaron NO es final (un cliente pudo haber pagado): queda
// `fallido`, MP lo reenvía y un job lo reintenta con backoff hasta 72 h (S3).

const migrationsFolder = path.join(path.dirname(fileURLToPath(import.meta.url)), "../drizzle");
const adminUrl = getDatabaseUrl();
const testDbName = `turnia_test_${randomUUID().replace(/-/g, "")}`;
const sufijo = randomUUID().replace(/-/g, "").slice(0, 16);
const workerRoleName = `turnia_whk_worker_${sufijo}`;
const rolePassword = randomBytes(24).toString("hex");

const conBase = (url: string, db: string) => {
  const u = new URL(url);
  u.pathname = `/${db}`;
  return u.toString();
};
const conCredenciales = (url: string, user: string, pass: string) => {
  const u = new URL(url);
  u.username = user;
  u.password = pass;
  return u.toString();
};

type Db = ReturnType<typeof drizzle<typeof schema>>;
let adminPool: Pool;
let adminDbPool: Pool;
let workerPool: Pool;
let workerDb: Db;

const q = async (text: string, params: unknown[] = []) =>
  (await adminDbPool.query(text, params)).rows as Record<string, unknown>[];
const fila = async (eventoId: string) =>
  (await q("select * from webhook_evento where evento_id = $1", [eventoId]))[0] as Record<
    string,
    unknown
  >;

const T0 = new Date("2030-01-06T12:00:00-03:00");
const min = (d: Date, m: number) => new Date(d.getTime() + m * 60_000);
const ms = (d: Date, x: number) => new Date(d.getTime() + x);
const nuevoId = () => randomUUID().replace(/-/g, "");
const registrar = (eventoId: string, ahora = T0, extra: Record<string, string> = {}) =>
  registrarWebhookEvento(workerDb, {
    proveedor: "mercadopago",
    eventoId,
    paymentId: "pay-1",
    userId: "123456",
    ahora,
    ...extra,
  });
const fallar = (eventoId: string, ahora: Date, resultado = "reintentos_agotados") =>
  marcarWebhookFallido(workerDb, { proveedor: "mercadopago", eventoId, resultado, ahora });
const reclamar = (ahora: Date, limite = 50) =>
  reclamarWebhooksFallidos(workerDb, { ahora, limite });

beforeAll(async () => {
  adminPool = tolerateForcedTermination(new Pool({ connectionString: adminUrl }));
  await adminPool.query(`create database "${testDbName}"`);
  const dbUrl = conBase(adminUrl, testDbName);
  adminDbPool = tolerateForcedTermination(new Pool({ connectionString: dbUrl }));
  await migrate(drizzle(adminDbPool, { schema }), { migrationsFolder });
  await adminDbPool.query(
    `create role "${workerRoleName}" login password '${rolePassword}' nosuperuser`,
  );
  await adminDbPool.query(`grant turnia_worker to "${workerRoleName}"`);
  workerPool = tolerateForcedTermination(
    new Pool({ connectionString: conCredenciales(dbUrl, workerRoleName, rolePassword), max: 8 }),
  );
  workerDb = drizzle(workerPool, { schema });
}, 30_000);

afterAll(async () => {
  await workerPool.end();
  await adminDbPool.query(`revoke turnia_worker from "${workerRoleName}"`);
  await adminDbPool.query(`drop role "${workerRoleName}"`);
  await adminDbPool.end();
  await adminPool.query(`drop database if exists "${testDbName}" with (force)`);
  await adminPool.end();
});

beforeEach(async () => {
  await q("delete from webhook_evento");
});

describe("registrarWebhookEvento guarda lo necesario para reprocesar", () => {
  it("la primera entrega guarda payment_id y user_id; la repetida no los pisa", async () => {
    const id = nuevoId();
    expect(await registrar(id)).toEqual({ nuevo: true, procesado: false, intento: 0 });
    expect(await fila(id)).toMatchObject({
      payment_id: "pay-1",
      mp_user_id: "123456",
      procesado_at: null,
      fallido_at: null,
      reproceso_intentos: 0,
    });
    expect(await registrar(id, min(T0, 1), { paymentId: "otro", userId: "999" })).toEqual({
      nuevo: false,
      procesado: false,
      intento: 0,
    });
    expect(await fila(id)).toMatchObject({ payment_id: "pay-1", mp_user_id: "123456" });
  });

  it("sin payment_id ni user_id sigue funcionando (columnas opcionales); ids inválidos se rechazan", async () => {
    const id = nuevoId();
    expect(
      await registrarWebhookEvento(workerDb, { proveedor: "mercadopago", eventoId: id, ahora: T0 }),
    ).toMatchObject({ nuevo: true });
    expect(await fila(id)).toMatchObject({ payment_id: null, mp_user_id: null });
    for (const extra of [{ paymentId: "a b" }, { userId: "no-numerico" }]) {
      const e = await registrar(nuevoId(), T0, extra).catch((x) => x);
      expect(e).toBeInstanceOf(PagoError);
      expect((e as PagoError).codigo).toBe("datos_invalidos");
    }
  });
});

describe("marcarWebhookFallido: agotar los reintentos no cierra el evento", () => {
  it("queda fallido (no procesado) con el próximo intento a +5 min", async () => {
    const id = nuevoId();
    await registrar(id);
    await fallar(id, min(T0, 3));
    expect(await fila(id)).toMatchObject({
      procesado_at: null,
      resultado: "reintentos_agotados",
      reproceso_intentos: 0,
    });
    expect((await fila(id)).fallido_at).toEqual(min(T0, 3));
    expect((await fila(id)).reproceso_proximo_at).toEqual(ms(min(T0, 3), esperaReprocesoMs(0)));
  });

  it("una reentrega de MP de un evento fallido se reprocesa (intento nuevo) y reprograma el siguiente", async () => {
    const id = nuevoId();
    await registrar(id);
    await fallar(id, min(T0, 3));

    const r = await registrar(id, min(T0, 10));
    expect(r).toEqual({ nuevo: false, procesado: false, intento: 1 });
    expect(await fila(id)).toMatchObject({ reproceso_intentos: 1, procesado_at: null });
    expect((await fila(id)).reproceso_proximo_at).toEqual(ms(min(T0, 10), esperaReprocesoMs(1)));

    // Cuando el reproceso termina bien, el evento se cierra y deja de estar fallido.
    await cerrarWebhookEvento(workerDb, {
      proveedor: "mercadopago",
      eventoId: id,
      resultado: "confirmado",
      ahora: min(T0, 11),
    });
    expect(await fila(id)).toMatchObject({
      fallido_at: null,
      reproceso_proximo_at: null,
      resultado: "confirmado",
    });
    expect(await registrar(id, min(T0, 12))).toEqual({
      nuevo: false,
      procesado: true,
      intento: 1,
    });
  });

  it("si el reproceso vuelve a agotarse queda fallido con más espera", async () => {
    const id = nuevoId();
    await registrar(id);
    await fallar(id, min(T0, 3));
    await registrar(id, min(T0, 10));
    await fallar(id, min(T0, 12));
    expect((await fila(id)).reproceso_proximo_at).toEqual(ms(min(T0, 12), esperaReprocesoMs(1)));
  });

  it("un evento ya procesado no vuelve a fallido; uno inexistente es pago_no_encontrado", async () => {
    const id = nuevoId();
    await registrar(id);
    await cerrarWebhookEvento(workerDb, {
      proveedor: "mercadopago",
      eventoId: id,
      resultado: "confirmado",
      ahora: T0,
    });
    await fallar(id, min(T0, 5));
    expect(await fila(id)).toMatchObject({ fallido_at: null, resultado: "confirmado" });
    const e = await fallar(nuevoId(), T0).catch((x) => x);
    expect((e as PagoError).codigo).toBe("pago_no_encontrado");
  });

  it("CHECK: un evento no puede estar procesado y fallido a la vez", async () => {
    const id = nuevoId();
    await registrar(id);
    await expect(
      adminDbPool.query(
        "update webhook_evento set procesado_at = now(), fallido_at = now() where evento_id = $1",
        [id],
      ),
    ).rejects.toMatchObject({ code: "23514" });
  });
});

describe("reclamarWebhooksFallidos: la reconciliación periódica (72 h)", () => {
  it("no toca lo que no está vencido ni lo que no es fallido", async () => {
    const [a, b, c] = [nuevoId(), nuevoId(), nuevoId()];
    await registrar(a); // en curso
    await registrar(b);
    await fallar(b, T0); // fallido, aún no toca
    await registrar(c);
    await cerrarWebhookEvento(workerDb, {
      proveedor: "mercadopago",
      eventoId: c,
      resultado: "confirmado",
      ahora: T0,
    });
    expect(await reclamar(min(T0, 4))).toEqual({ reprocesar: [], abandonados: [] });
  });

  it("devuelve los vencidos con su intento y los reprograma con backoff creciente", async () => {
    const id = nuevoId();
    await registrar(id);
    await fallar(id, T0);

    const r1 = await reclamar(min(T0, 6));
    expect(r1.abandonados).toEqual([]);
    expect(r1.reprocesar).toEqual([
      { eventoId: id, paymentId: "pay-1", userId: "123456", intento: 1 },
    ]);
    expect((await fila(id)).reproceso_proximo_at).toEqual(ms(min(T0, 6), esperaReprocesoMs(1)));
    // Todavía fallido (no se cierra hasta que un job lo procese bien) pero sin repetirse hasta entonces.
    expect(await fila(id)).toMatchObject({ procesado_at: null, reproceso_intentos: 1 });
    expect((await reclamar(min(T0, 10))).reprocesar).toEqual([]);

    const r2 = await reclamar(min(T0, 6 + 10));
    expect(r2.reprocesar).toMatchObject([{ eventoId: id, intento: 2 }]);
    expect((await fila(id)).reproceso_proximo_at).toEqual(ms(min(T0, 16), esperaReprocesoMs(2)));
  });

  it("reclamos simultáneos: cada evento sale una sola vez", async () => {
    const ids = [nuevoId(), nuevoId(), nuevoId(), nuevoId()];
    for (const id of ids) {
      await registrar(id);
      await fallar(id, T0);
    }
    const rs = await Promise.all([1, 2, 3, 4].map(() => reclamar(min(T0, 6), 2)));
    const salidos = rs.flatMap((r) => r.reprocesar.map((e) => e.eventoId));
    expect(salidos.sort()).toEqual([...ids].sort());
    expect(new Set(salidos).size).toBe(ids.length);
  });

  it("después de 72 h se abandona: una sola alerta y nunca más se reprocesa", async () => {
    const id = nuevoId();
    await registrar(id);
    await fallar(id, T0);
    const tarde = ms(T0, RECONCILIACION_PLAZO_MS + 60_000);

    expect(await reclamar(tarde)).toEqual({ reprocesar: [], abandonados: [id] });
    expect((await fila(id)).abandonado_at).toEqual(tarde);
    expect(await reclamar(ms(tarde, 3_600_000))).toEqual({ reprocesar: [], abandonados: [] });
    // Una reentrega de MP todavía lo puede reprocesar.
    expect(await registrar(id, ms(tarde, 7_200_000))).toMatchObject({
      procesado: false,
      intento: 1,
    });
  });

  it("un evento sin payment_id no se puede reprocesar: se abandona con alerta a las 72 h", async () => {
    const id = nuevoId();
    await registrarWebhookEvento(workerDb, { proveedor: "mercadopago", eventoId: id, ahora: T0 });
    await fallar(id, T0);
    expect(await reclamar(min(T0, 6))).toEqual({ reprocesar: [], abandonados: [] });
    const tarde = ms(T0, RECONCILIACION_PLAZO_MS + 60_000);
    expect((await reclamar(tarde)).abandonados).toEqual([id]);
  });

  it("valida el límite", async () => {
    for (const limite of [0, -1, 1.5, 5000]) {
      const e = await reclamar(T0, limite).catch((x) => x);
      expect((e as PagoError).codigo).toBe("datos_invalidos");
    }
  });
});
