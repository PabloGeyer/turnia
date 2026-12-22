import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { constraintDe, crearEntorno, type Entorno, sqlstate, type Tenant } from "./test-harness.js";
import {
  conectarWaCuenta,
  desconectarWaCuenta,
  estadoConexionWa,
  leerWaCuenta,
  leerWaCuentaParaEnvio,
  negocioPorPhoneNumberId,
} from "./wa-cuenta.js";

// Fase 5 · T2 (S4): la cuenta de WhatsApp del negocio (1:1). El token va cifrado (la base nunca lo ve en claro),
// solo lo ven el owner y el worker; al staff le llega "conectado / no conectado" por una función definer.

let env: Entorno;
beforeAll(async () => {
  env = await crearEntorno();
}, 60_000);
afterAll(async () => {
  await env.cerrar();
});

const ctxOwner = (t: Tenant) => ({ usuarioId: t.owner, negocioId: t.negocioId });
const ctxStaff = (t: Tenant) => ({ usuarioId: t.staff, negocioId: t.negocioId });
const TOKEN = "v1:TOKEN-WHATSAPP-CIFRADO-SECRETO";
const pid = () => String(Math.floor(1e14 + Math.random() * 9e14));
const cuenta = (phoneNumberId = pid()) => ({
  phoneNumberId,
  wabaId: "104902345678901",
  displayPhone: "+54 9 11 5555-0000",
  accessTokenCifrado: TOKEN,
});

describe("conectarWaCuenta / leerWaCuenta / desconectarWaCuenta (owner)", () => {
  it("el owner conecta, relee (sin token) y reemplaza; desconectar borra la fila", async () => {
    const t = await env.crearTenant();
    expect(await leerWaCuenta(env.appDb, ctxOwner(t))).toBeNull();
    const c1 = cuenta();
    await conectarWaCuenta(env.appDb, ctxOwner(t), c1);
    const leida = await leerWaCuenta(env.appDb, ctxOwner(t));
    expect(leida).toMatchObject({
      phoneNumberId: c1.phoneNumberId,
      wabaId: c1.wabaId,
      displayPhone: c1.displayPhone,
    });
    expect(leida?.conectadoAt).toBeInstanceOf(Date);
    expect(JSON.stringify(leida)).not.toContain("TOKEN");
    const c2 = { ...cuenta(), accessTokenCifrado: "v1:OTRO-TOKEN" };
    await conectarWaCuenta(env.appDb, ctxOwner(t), c2);
    expect((await leerWaCuenta(env.appDb, ctxOwner(t)))?.phoneNumberId).toBe(c2.phoneNumberId);
    expect(
      await env.q("select access_token_cifrado from wa_cuenta where negocio_id = $1", [
        t.negocioId,
      ]),
    ).toEqual([{ access_token_cifrado: "v1:OTRO-TOKEN" }]);
    expect(await desconectarWaCuenta(env.appDb, ctxOwner(t))).toBe(true);
    expect(await desconectarWaCuenta(env.appDb, ctxOwner(t))).toBe(false);
    expect(await leerWaCuenta(env.appDb, ctxOwner(t))).toBeNull();
  });

  it("el staff no conecta (solo_owner), no lee la fila y no desconecta; no cambia nada", async () => {
    const t = await env.crearTenant();
    await expect(conectarWaCuenta(env.appDb, ctxStaff(t), cuenta())).rejects.toMatchObject({
      codigo: "solo_owner",
    });
    await conectarWaCuenta(env.appDb, ctxOwner(t), cuenta());
    expect(await leerWaCuenta(env.appDb, ctxStaff(t))).toBeNull();
    await expect(conectarWaCuenta(env.appDb, ctxStaff(t), cuenta())).rejects.toMatchObject({
      codigo: "solo_owner",
    });
    expect(await desconectarWaCuenta(env.appDb, ctxStaff(t))).toBe(false);
    expect(await leerWaCuenta(env.appDb, ctxOwner(t))).not.toBeNull();
    const staff = env.asApp(t.negocioId, t.staff);
    expect(await staff("select 1 from wa_cuenta")).toHaveLength(0);
    expect(
      await sqlstate(
        staff(
          "insert into wa_cuenta (negocio_id, phone_number_id, waba_id, display_phone, access_token_cifrado) values ($1, '999', '1', '+1', 'x')",
          [t.negocioId],
        ),
      ),
    ).toBe("42501");
  });

  it("un owner de otro negocio no ve, no pisa y no borra la cuenta ajena", async () => {
    const a = await env.crearTenant();
    const b = await env.crearTenant();
    const ca = cuenta();
    await conectarWaCuenta(env.appDb, ctxOwner(a), ca);
    expect(await leerWaCuenta(env.appDb, ctxOwner(b))).toBeNull();
    expect(
      await leerWaCuenta(env.appDb, { usuarioId: b.owner, negocioId: a.negocioId }),
    ).toBeNull();
    await expect(
      conectarWaCuenta(env.appDb, { usuarioId: b.owner, negocioId: a.negocioId }, cuenta()),
    ).rejects.toMatchObject({ codigo: "solo_owner" });
    const bOwner = env.asApp(b.negocioId, b.owner);
    expect(await bOwner("delete from wa_cuenta where negocio_id = $1", [a.negocioId])).toEqual([]);
    expect(await leerWaCuenta(env.appDb, ctxOwner(a))).toMatchObject({
      phoneNumberId: ca.phoneNumberId,
    });
  });

  it("un número de WhatsApp pertenece a un solo negocio (global): el segundo recibe numero_en_uso y el primero queda intacto", async () => {
    const a = await env.crearTenant();
    const b = await env.crearTenant();
    const ca = cuenta();
    await conectarWaCuenta(env.appDb, ctxOwner(a), ca);
    await expect(
      conectarWaCuenta(env.appDb, ctxOwner(b), { ...cuenta(), phoneNumberId: ca.phoneNumberId }),
    ).rejects.toMatchObject({ codigo: "numero_en_uso" });
    expect(await leerWaCuenta(env.appDb, ctxOwner(b))).toBeNull();
    expect(await leerWaCuenta(env.appDb, ctxOwner(a))).toMatchObject({
      phoneNumberId: ca.phoneNumberId,
    });
    expect(
      await sqlstate(
        env.q(
          "insert into wa_cuenta (negocio_id, phone_number_id, waba_id, display_phone, access_token_cifrado) values ($1, $2, '1', '+1', 'x')",
          [b.negocioId, ca.phoneNumberId],
        ),
      ),
    ).toBe("23505");
    // reconectar el mismo número en el mismo negocio es un reemplazo, no un conflicto
    await conectarWaCuenta(env.appDb, ctxOwner(a), { ...ca, accessTokenCifrado: "v1:RENOVADO" });
  });

  it("valida la entrada: ids numéricos acotados, token no vacío; nada se guarda", async () => {
    const t = await env.crearTenant();
    const malas = [
      { ...cuenta(), phoneNumberId: "" },
      { ...cuenta(), phoneNumberId: "abc" },
      { ...cuenta(), phoneNumberId: "1".repeat(33) },
      { ...cuenta(), wabaId: "12 3" },
      { ...cuenta(), displayPhone: "" },
      { ...cuenta(), displayPhone: "x".repeat(33) },
      { ...cuenta(), accessTokenCifrado: "" },
      { ...cuenta(), accessTokenCifrado: "x".repeat(4097) },
    ];
    for (const m of malas) {
      await expect(conectarWaCuenta(env.appDb, ctxOwner(t), m)).rejects.toMatchObject({
        codigo: "datos_invalidos",
      });
    }
    expect(
      await env.q("select 1 from wa_cuenta where negocio_id = $1", [t.negocioId]),
    ).toHaveLength(0);
    expect(
      await constraintDe(
        env.q(
          "insert into wa_cuenta (negocio_id, phone_number_id, waba_id, display_phone, access_token_cifrado) values ($1, 'abc', '1', '+1', 'x')",
          [t.negocioId],
        ),
      ),
    ).toBe("wa_cuenta_phone_number_id_check");
    expect(
      await constraintDe(
        env.q(
          "insert into wa_cuenta (negocio_id, phone_number_id, waba_id, display_phone, access_token_cifrado) values ($1, '123', '1', '+1', '')",
          [t.negocioId],
        ),
      ),
    ).toBe("wa_cuenta_token_check");
  });
});

describe("estadoConexionWa: lo único que ve el staff", () => {
  it("cualquier miembro ve conectado + número visible, nunca el token; un no miembro ve 'no conectado'", async () => {
    const t = await env.crearTenant();
    const otro = await env.crearTenant();
    expect(await estadoConexionWa(env.appDb, ctxStaff(t))).toEqual({
      conectado: false,
      conectadoAt: null,
      displayPhone: null,
    });
    const c = cuenta();
    await conectarWaCuenta(env.appDb, ctxOwner(t), c);
    for (const ctx of [ctxStaff(t), ctxOwner(t)]) {
      const e = await estadoConexionWa(env.appDb, ctx);
      expect(e).toMatchObject({ conectado: true, displayPhone: c.displayPhone });
      expect(e.conectadoAt).toBeInstanceOf(Date);
      expect(Object.keys(e).sort()).toEqual(["conectado", "conectadoAt", "displayPhone"]);
    }
    expect(
      await estadoConexionWa(env.appDb, { usuarioId: otro.owner, negocioId: t.negocioId }),
    ).toEqual({ conectado: false, conectadoAt: null, displayPhone: null });
    expect(await estadoConexionWa(env.appDb, ctxOwner(otro))).toMatchObject({ conectado: false });
  });

  it("wa_conexion_estado: SECURITY DEFINER con search_path fijado (pg_temp al final), sin EXECUTE para PUBLIC ni el worker", async () => {
    const [f] = await env.q(
      `select prosecdef, proconfig, proacl::text as acl from pg_proc
       where proname = 'wa_conexion_estado' and pronamespace = 'public'::regnamespace`,
    );
    expect(f?.prosecdef).toBe(true);
    expect(f?.proconfig).toEqual(
      expect.arrayContaining(["search_path=pg_catalog, public, pg_temp", "row_security=off"]),
    );
    expect(String(f?.acl)).toContain("turnia_app=X");
    expect(String(f?.acl)).not.toMatch(/(^\{|,)=X/);
    expect(await sqlstate(env.asWorker("select * from public.wa_conexion_estado()"))).toBe("42501");
  });
});

describe("worker: lee lo mínimo para enviar y para rutear el webhook, sin tenant", () => {
  it("encuentra el negocio por phone_number_id y lee el token cifrado de ese negocio", async () => {
    const t = await env.crearTenant();
    const c = cuenta();
    await conectarWaCuenta(env.appDb, ctxOwner(t), c);
    expect(await negocioPorPhoneNumberId(env.workerDb, c.phoneNumberId)).toBe(t.negocioId);
    expect(await negocioPorPhoneNumberId(env.workerDb, pid())).toBeNull();
    expect(await leerWaCuentaParaEnvio(env.workerDb, t.negocioId)).toEqual({
      negocioId: t.negocioId,
      phoneNumberId: c.phoneNumberId,
      wabaId: c.wabaId,
      accessTokenCifrado: TOKEN,
    });
    expect(await leerWaCuentaParaEnvio(env.workerDb, randomUUID())).toBeNull();
    await expect(negocioPorPhoneNumberId(env.workerDb, "no es un id")).rejects.toMatchObject({
      codigo: "datos_invalidos",
    });
  });

  it("grants por columna: sin SELECT *, sin display_phone/conectado_at, sin escribir ni borrar", async () => {
    const t = await env.crearTenant();
    const c = cuenta();
    await conectarWaCuenta(env.appDb, ctxOwner(t), c);
    expect(await sqlstate(env.asWorker("select * from wa_cuenta"))).toBe("42501");
    expect(await sqlstate(env.asWorker("select display_phone from wa_cuenta"))).toBe("42501");
    expect(await sqlstate(env.asWorker("select conectado_at from wa_cuenta"))).toBe("42501");
    expect(
      await env.asWorker(
        "select negocio_id, phone_number_id, waba_id, access_token_cifrado from wa_cuenta where negocio_id = $1",
        [t.negocioId],
      ),
    ).toHaveLength(1);
    expect(
      await sqlstate(
        env.asWorker("update wa_cuenta set access_token_cifrado = 'x' where negocio_id = $1", [
          t.negocioId,
        ]),
      ),
    ).toBe("42501");
    expect(
      await sqlstate(env.asWorker("delete from wa_cuenta where negocio_id = $1", [t.negocioId])),
    ).toBe("42501");
    expect(
      await sqlstate(
        env.asWorker(
          "insert into wa_cuenta (negocio_id, phone_number_id, waba_id, display_phone, access_token_cifrado) values ($1, '1', '1', '+1', 'x')",
          [randomUUID()],
        ),
      ),
    ).toBe("42501");
  });
});
