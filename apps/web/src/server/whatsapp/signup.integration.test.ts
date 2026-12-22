import { descifrarToken } from "@turnia/core";
import { crearProveedorWhatsAppFalso, type ProveedorWhatsAppFalso } from "@turnia/whatsapp";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type BasePrueba, crearBasePrueba } from "../../test-support/base-datos";
import { crearRegistroUsados } from "../pagos/estado-oauth";
import { claveWhatsAppDesdeEnv } from "./clave";
import { conectarWaCuenta, desconectarWaCuenta, estadoConexionWa, leerWaCuenta } from "./cuenta";
import { COOKIE_SIGNUP } from "./estado-signup";
import { type DepsSignup, iniciarSignup, manejarSignup } from "./signup";

const ORIGEN = "http://localhost:3000";
const clave = claveWhatsAppDesdeEnv({ NODE_ENV: "test" });
const PHONE = "104500000000001";
const WABA = "300600000000001";

let base: BasePrueba;
beforeAll(async () => {
  base = await crearBasePrueba();
}, 30_000);
afterAll(async () => {
  await base?.cerrar();
});

type Ctx = { usuarioId: string; negocioId: string; rol: string } | null;

function proveedorConNumero(phone = PHONE) {
  const p = crearProveedorWhatsAppFalso();
  p.definirNumeros([
    { id: phone, numeroVisible: "+54 9 11 5555-0000", nombreVerificado: "N", calidad: "GREEN" },
  ]);
  const llamadas: string[] = [];
  const envolver = <K extends "intercambiarCodigo" | "obtenerNumeros" | "suscribirApp">(k: K) => {
    const original = p[k].bind(p) as (i: never) => Promise<unknown>;
    (p as unknown as Record<string, unknown>)[k] = (i: never) => {
      llamadas.push(k);
      return original(i);
    };
  };
  envolver("intercambiarCodigo");
  envolver("obtenerNumeros");
  envolver("suscribirApp");
  return { p, llamadas };
}

function deps(ctx: Ctx, p: ProveedorWhatsAppFalso, o: Partial<DepsSignup> = {}): DepsSignup {
  return {
    origenes: [ORIGEN],
    contexto: async () => ctx,
    proveedor: p,
    clave: () => clave,
    usados: crearRegistroUsados(),
    ahora: () => new Date(),
    guardar: (c, cuenta) => conectarWaCuenta(base.db, c, cuenta),
    ...o,
  };
}

function iniciar(usuarioId: string, negocioId: string, rol = "owner") {
  const r = iniciarSignup({ usuarioId, negocioId, rol, clave, ahora: new Date() });
  if (!r.ok) throw new Error(r.codigo);
  return r;
}

function pedir(
  cuerpo: unknown,
  cookie?: string,
  headers: Record<string, string> = { origin: ORIGEN },
) {
  return new Request(`${ORIGEN}/api/whatsapp/signup`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(cookie ? { cookie: `${COOKIE_SIGNUP}=${cookie}` } : {}),
      ...headers,
    },
    body: typeof cuerpo === "string" ? cuerpo : JSON.stringify(cuerpo),
  });
}

const filas = async (n: string) =>
  (await base.admin.query("select * from wa_cuenta where negocio_id = $1", [n])).rows;
const ctxOwner = () => ({ usuarioId: base.owner, negocioId: base.negocio, rol: "owner" });
const cuerpoOk = (state: string, extra: object = {}) => ({
  state,
  code: "codigo-de-meta",
  wabaId: WABA,
  phoneNumberId: PHONE,
  ...extra,
});
async function codigo(res: Response) {
  return ((await res.json()) as { codigo: string }).codigo;
}

describe("iniciarSignup", () => {
  it("solo el dueño inicia", () => {
    expect(
      iniciarSignup({
        usuarioId: base.staff,
        negocioId: base.negocio,
        rol: "staff",
        clave,
        ahora: new Date(),
      }),
    ).toEqual({ ok: false, codigo: "solo_owner" });
  });
});

describe("Embedded Signup con proveedor falso y base real", () => {
  it("conecta: token cifrado (nunca en claro), número del WABA, app suscrita y cookie borrada", async () => {
    const { p, llamadas } = proveedorConNumero();
    const ini = iniciar(base.owner, base.negocio);
    const res = await manejarSignup(pedir(cuerpoOk(ini.state), ini.cookie), deps(ctxOwner(), p));
    expect(res.status).toBe(200);
    expect(await codigo(res.clone())).toBe("conectado");
    expect(res.headers.get("set-cookie")).toMatch(/Max-Age=0/i);
    expect(llamadas).toEqual(["intercambiarCodigo", "obtenerNumeros", "suscribirApp"]);

    const [f] = await filas(base.negocio);
    expect(f.phone_number_id).toBe(PHONE);
    expect(f.waba_id).toBe(WABA);
    expect(f.display_phone).toBe("+54 9 11 5555-0000");
    expect(f.access_token_cifrado).toMatch(/^v1:/);
    expect(f.access_token_cifrado).not.toContain("falso-business-token");
    expect(descifrarToken(f.access_token_cifrado, clave)).toMatch(/^falso-business-token-/);

    // Nada del token sale en la respuesta ni hacia el panel.
    expect(await res.text()).not.toMatch(/falso-business-token|v1:/);
    const visible = await leerWaCuenta(base.db, { usuarioId: base.owner, negocioId: base.negocio });
    expect(JSON.stringify(visible)).not.toMatch(/cifrado|token/i);
  });

  it("el staff ve estado conectado/no conectado sin tokens ni ids", async () => {
    const e = await estadoConexionWa(base.db, { usuarioId: base.staff, negocioId: base.negocio });
    expect(e).toMatchObject({ conectado: true, displayPhone: "+54 9 11 5555-0000" });
    expect(JSON.stringify(e)).not.toContain(PHONE);
    expect(
      await leerWaCuenta(base.db, { usuarioId: base.staff, negocioId: base.negocio }),
    ).toBeNull();
    const otroNegocio = await estadoConexionWa(base.db, {
      usuarioId: base.otro,
      negocioId: base.negocio2,
    });
    expect(otroNegocio.conectado).toBe(false);
  });

  it("reconectar con otro número reemplaza la fila (una sola)", async () => {
    const { p } = proveedorConNumero("104500000000002");
    const ini = iniciar(base.owner, base.negocio);
    const res = await manejarSignup(
      pedir(cuerpoOk(ini.state, { phoneNumberId: "104500000000002" }), ini.cookie),
      deps(ctxOwner(), p),
    );
    expect(await codigo(res)).toBe("conectado");
    const f = await filas(base.negocio);
    expect(f).toHaveLength(1);
    expect(f[0].phone_number_id).toBe("104500000000002");
  });

  it("origen no permitido o ausente → 403 antes de tocar nada", async () => {
    const { p, llamadas } = proveedorConNumero();
    const ini = iniciar(base.owner, base.negocio);
    for (const headers of [{ origin: "https://evil.example" }, {}]) {
      const res = await manejarSignup(
        pedir(cuerpoOk(ini.state), ini.cookie, headers),
        deps(ctxOwner(), p),
      );
      expect(res.status).toBe(403);
      expect(await codigo(res)).toBe("origen");
    }
    expect(llamadas).toEqual([]);
  });

  it("sin sesión → 401", async () => {
    const { p, llamadas } = proveedorConNumero();
    const ini = iniciar(base.owner, base.negocio);
    const res = await manejarSignup(pedir(cuerpoOk(ini.state), ini.cookie), deps(null, p));
    expect(res.status).toBe(401);
    expect(llamadas).toEqual([]);
  });

  it("el staff no conecta: no se intercambia el código ni se guarda nada", async () => {
    const { p, llamadas } = proveedorConNumero("104500000000009");
    const ini = iniciar(base.staff, base.negocio, "owner"); // state válido, pero el rol real es staff
    const res = await manejarSignup(
      pedir(cuerpoOk(ini.state, { phoneNumberId: "104500000000009" }), ini.cookie),
      deps({ usuarioId: base.staff, negocioId: base.negocio, rol: "staff" }, p),
    );
    expect(res.status).toBe(403);
    expect(await codigo(res)).toBe("solo_owner");
    expect(llamadas).toEqual([]);
    expect((await filas(base.negocio))[0].phone_number_id).not.toBe("104500000000009");
  });

  describe("state", () => {
    const casos: Array<[string, (ini: ReturnType<typeof iniciar>) => Promise<Response>, number]> = [
      [
        "sin cookie",
        async (ini) =>
          manejarSignup(pedir(cuerpoOk(ini.state)), deps(ctxOwner(), proveedorConNumero().p)),
        400,
      ],
      [
        "state ajeno",
        async (ini) =>
          manejarSignup(
            pedir(cuerpoOk("otro-state"), ini.cookie),
            deps(ctxOwner(), proveedorConNumero().p),
          ),
        400,
      ],
      [
        "vencido",
        async (ini) =>
          manejarSignup(
            pedir(cuerpoOk(ini.state), ini.cookie),
            deps(ctxOwner(), proveedorConNumero().p, {
              ahora: () => new Date(Date.now() + 11 * 60 * 1000),
            }),
          ),
        400,
      ],
      [
        "de otro usuario",
        async (ini) =>
          manejarSignup(
            pedir(cuerpoOk(ini.state), ini.cookie),
            deps(
              { usuarioId: base.staff, negocioId: base.negocio, rol: "owner" },
              proveedorConNumero().p,
            ),
          ),
        400,
      ],
      [
        "de otro negocio",
        async (ini) =>
          manejarSignup(
            pedir(cuerpoOk(ini.state), ini.cookie),
            deps(
              { usuarioId: base.owner, negocioId: base.negocio2, rol: "owner" },
              proveedorConNumero().p,
            ),
          ),
        400,
      ],
    ];
    for (const [nombre, ejecutar, status] of casos) {
      it(`rechaza: ${nombre}`, async () => {
        const antes = await filas(base.negocio);
        const ini = iniciar(base.owner, base.negocio);
        const res = await ejecutar(ini);
        expect(res.status).toBe(status);
        expect(await codigo(res)).toBe("estado");
        expect(await filas(base.negocio)).toEqual(antes);
      });
    }

    it("un state ya usado no sirve de nuevo (aunque la cookie siga)", async () => {
      const { p, llamadas } = proveedorConNumero("104500000000003");
      const ini = iniciar(base.owner, base.negocio);
      const d = deps(ctxOwner(), p);
      const c = cuerpoOk(ini.state, { phoneNumberId: "104500000000003" });
      expect(await codigo(await manejarSignup(pedir(c, ini.cookie), d))).toBe("conectado");
      const segunda = await manejarSignup(pedir(c, ini.cookie), d);
      expect(segunda.status).toBe(400);
      expect(await codigo(segunda)).toBe("estado");
      expect(llamadas.filter((x) => x === "intercambiarCodigo")).toHaveLength(1);
    });
  });

  it("producción sin WHATSAPP_TOKENS_KEY falla cerrado: 500 config, sin intercambiar ni guardar", async () => {
    const { p, llamadas } = proveedorConNumero("104500000000004");
    const ini = iniciar(base.owner, base.negocio);
    const res = await manejarSignup(
      pedir(cuerpoOk(ini.state, { phoneNumberId: "104500000000004" }), ini.cookie),
      deps(ctxOwner(), p, {
        clave: () => claveWhatsAppDesdeEnv({ NODE_ENV: "production" }),
      }),
    );
    expect(res.status).toBe(500);
    expect(await codigo(res)).toBe("config");
    expect(llamadas).toEqual([]);
    expect((await filas(base.negocio))[0].phone_number_id).not.toBe("104500000000004");
  });

  it("cuerpo inválido, no JSON o demasiado grande → 400 sin tocar nada", async () => {
    const { p, llamadas } = proveedorConNumero();
    const ini = iniciar(base.owner, base.negocio);
    const d = deps(ctxOwner(), p);
    for (const cuerpo of [
      "no es json",
      JSON.stringify({ ...cuerpoOk(ini.state), wabaId: "no-numerico" }),
      JSON.stringify({ ...cuerpoOk(ini.state), phoneNumberId: "../x" }),
      JSON.stringify({ ...cuerpoOk(ini.state), extra: 1 }),
      JSON.stringify({ ...cuerpoOk(ini.state), code: "x".repeat(10_000) }),
      JSON.stringify({ state: ini.state }),
    ]) {
      const res = await manejarSignup(pedir(cuerpo, ini.cookie), d);
      expect(res.status).toBe(400);
      expect(await codigo(res)).toBe("peticion");
    }
    expect(llamadas).toEqual([]);
  });

  it("Meta rechaza el código → 502, nada guardado y sin filtrar el detalle", async () => {
    const { p } = proveedorConNumero("104500000000005");
    const ini = iniciar(base.owner, base.negocio);
    const res = await manejarSignup(
      pedir(
        cuerpoOk(ini.state, { code: "invalido", phoneNumberId: "104500000000005" }),
        ini.cookie,
      ),
      deps(ctxOwner(), p),
    );
    expect(res.status).toBe(502);
    expect(await codigo(res)).toBe("error");
    expect((await filas(base.negocio))[0].phone_number_id).not.toBe("104500000000005");
  });

  it("un número que no es de ese WABA no se conecta ni se suscribe la app", async () => {
    const { p, llamadas } = proveedorConNumero(PHONE);
    const ini = iniciar(base.owner, base.negocio);
    const res = await manejarSignup(
      pedir(cuerpoOk(ini.state, { phoneNumberId: "999900000000001" }), ini.cookie),
      deps(ctxOwner(), p),
    );
    expect(res.status).toBe(400);
    expect(await codigo(res)).toBe("numero");
    expect(llamadas).not.toContain("suscribirApp");
    expect((await filas(base.negocio))[0].phone_number_id).not.toBe("999900000000001");
  });

  it("sin phoneNumberId usa el único número del WABA; con varios pide elegir", async () => {
    const { p } = proveedorConNumero("104500000000006");
    const ini = iniciar(base.owner, base.negocio);
    const sinNumero = { state: ini.state, code: "c", wabaId: WABA };
    const ok = await manejarSignup(pedir(sinNumero, ini.cookie), deps(ctxOwner(), p));
    expect(await codigo(ok)).toBe("conectado");
    expect((await filas(base.negocio))[0].phone_number_id).toBe("104500000000006");

    const varios = crearProveedorWhatsAppFalso();
    varios.definirNumeros([
      { id: "1", numeroVisible: "a", nombreVerificado: null, calidad: null },
      { id: "2", numeroVisible: "b", nombreVerificado: null, calidad: null },
    ]);
    const ini2 = iniciar(base.owner, base.negocio);
    const res = await manejarSignup(
      pedir({ state: ini2.state, code: "c", wabaId: WABA }, ini2.cookie),
      deps(ctxOwner(), varios),
    );
    expect(await codigo(res)).toBe("numero");
  });

  it("un número ya conectado a otro negocio → 409 numero_en_uso, sin pisar al otro", async () => {
    const { p } = proveedorConNumero("104500000000006"); // ya es del primer negocio
    const ini = iniciar(base.otro, base.negocio2);
    const res = await manejarSignup(
      pedir(cuerpoOk(ini.state, { phoneNumberId: "104500000000006" }), ini.cookie),
      deps({ usuarioId: base.otro, negocioId: base.negocio2, rol: "owner" }, p),
    );
    expect(res.status).toBe(409);
    expect(await codigo(res)).toBe("numero_en_uso");
    expect(await filas(base.negocio2)).toHaveLength(0);
  });
});

describe("desconectar", () => {
  it("el staff no desconecta; el dueño borra la fila (el token deja de existir)", async () => {
    const staffCtx = { usuarioId: base.staff, negocioId: base.negocio };
    expect(await desconectarWaCuenta(base.db, staffCtx)).toBe(false);
    expect(await filas(base.negocio)).toHaveLength(1);
    expect(
      await desconectarWaCuenta(base.db, { usuarioId: base.owner, negocioId: base.negocio }),
    ).toBe(true);
    expect(await filas(base.negocio)).toHaveLength(0);
    const e = await estadoConexionWa(base.db, staffCtx);
    expect(e.conectado).toBe(false);
  });

  it("el dueño de otro negocio no toca la cuenta ajena", async () => {
    const { p } = proveedorConNumero("104500000000007");
    const ini = iniciar(base.owner, base.negocio);
    await manejarSignup(
      pedir(cuerpoOk(ini.state, { phoneNumberId: "104500000000007" }), ini.cookie),
      deps(ctxOwner(), p),
    );
    expect(
      await desconectarWaCuenta(base.db, { usuarioId: base.otro, negocioId: base.negocio }),
    ).toBe(false);
    expect(await filas(base.negocio)).toHaveLength(1);
  });
});
