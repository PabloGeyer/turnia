import { hashDeCodigoVerificacion } from "@turnia/db";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { type BasePrueba, crearBasePrueba } from "../../test-support/base-datos";
import {
  confirmarCodigoPanel,
  guardarCelularPanel,
  guardarPreferenciasPanel,
  leerAlertasPanel,
  mensajeAlertas,
  pedirCodigoPanel,
  preferenciasDeFormulario,
} from "./panel";

let base: BasePrueba;
beforeAll(async () => {
  base = await crearBasePrueba();
}, 60_000);
afterAll(async () => {
  await base?.cerrar();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

const owner = () => ({ usuarioId: base.owner, negocioId: base.negocio });
const staff = () => ({ usuarioId: base.staff, negocioId: base.negocio });
const otro = () => ({ usuarioId: base.otro, negocioId: base.negocio2 });
const fila = async (negocio: string) =>
  (await base.admin.query("select * from alertas_negocio where negocio_id = $1", [negocio]))
    .rows[0] as Record<string, unknown> | undefined;

function formulario(campos: Record<string, string>): FormData {
  const f = new FormData();
  for (const [k, v] of Object.entries(campos)) f.set(k, v);
  return f;
}
const COMPLETO = {
  senaRecibida: "on",
  resumenDiario: "on",
  resumenDiarioHora: "7",
  resumenSemanalDia: "1",
  resumenSemanalHora: "9",
  recordatorioHora: "11",
};

describe("preferenciasDeFormulario", () => {
  it("las casillas ausentes son falso y las horas son enteros", () => {
    const r = preferenciasDeFormulario(formulario(COMPLETO));
    expect(r).toEqual({
      ok: true,
      cambios: {
        senaRecibida: true,
        turnoCancelado: false,
        resumenDiario: true,
        resumenDiarioHora: 7,
        resumenSemanal: false,
        resumenSemanalDia: 1,
        resumenSemanalHora: 9,
        algoAndaMal: false,
        recordatorioHora: 11,
      },
    });
  });

  it("rechaza horas fuera de 0-23, día fuera de 0-6, vacíos y basura", () => {
    for (const malo of [
      { resumenDiarioHora: "24" },
      { resumenDiarioHora: "-1" },
      { resumenDiarioHora: "7.5" },
      { resumenDiarioHora: "" },
      { resumenDiarioHora: "1e1" },
      { resumenSemanalDia: "7" },
      { resumenSemanalHora: "abc" },
      { recordatorioHora: "99" },
    ]) {
      expect(preferenciasDeFormulario(formulario({ ...COMPLETO, ...malo }))).toEqual({
        ok: false,
        codigo: "datos_invalidos",
      });
    }
    const sinHora = { ...COMPLETO } as Record<string, string>;
    delete sinHora.resumenDiarioHora;
    expect(preferenciasDeFormulario(formulario(sinHora))).toEqual({
      ok: false,
      codigo: "datos_invalidos",
    });
  });
});

describe("alertas: preferencias (S7), solo el dueño escribe (S10)", () => {
  it("sin configurar, cualquier miembro ve los valores por defecto (todo activo salvo el semanal)", async () => {
    for (const c of [owner(), staff()]) {
      const v = await leerAlertasPanel(base.db, c);
      expect(v.preferencias).toMatchObject({
        senaRecibida: true,
        turnoCancelado: true,
        resumenDiario: true,
        resumenSemanal: false,
        algoAndaMal: true,
      });
      expect(v.celularVerificado).toBe(false);
    }
  });

  it("el staff no guarda nada: solo_owner y la base queda igual", async () => {
    const antes = await fila(base.negocio);
    const r = await guardarPreferenciasPanel(base.db, staff(), {
      senaRecibida: false,
    });
    expect(r).toEqual({ ok: false, codigo: "solo_owner" });
    expect(await fila(base.negocio)).toEqual(antes);
    expect(await guardarCelularPanel(base.db, staff(), "11 5555-0000")).toEqual({
      ok: false,
      codigo: "solo_owner",
    });
    expect(await fila(base.negocio)).toEqual(antes);
  });

  it("el dueño guarda las preferencias y se leen de vuelta (miembros ven el estado; el staff no ve el celular)", async () => {
    const f = preferenciasDeFormulario(formulario(COMPLETO));
    if (!f.ok) throw new Error("formulario inválido");
    expect(await guardarPreferenciasPanel(base.db, owner(), f.cambios)).toEqual({ ok: true });
    const v = await leerAlertasPanel(base.db, owner());
    expect(v.preferencias).toMatchObject({
      senaRecibida: true,
      turnoCancelado: false,
      resumenDiario: true,
      resumenDiarioHora: 7,
      resumenSemanal: false,
      resumenSemanalDia: 1,
      resumenSemanalHora: 9,
      algoAndaMal: false,
      recordatorioHora: 11,
    });
    const s = await leerAlertasPanel(base.db, staff());
    expect(s.preferencias.turnoCancelado).toBe(false);
    expect(s.celular).toBeNull();
  });

  it("valores fuera de rango no se guardan", async () => {
    const antes = await fila(base.negocio);
    const r = await guardarPreferenciasPanel(base.db, owner(), { resumenDiarioHora: 30 });
    expect(r).toEqual({ ok: false, codigo: "datos_invalidos" });
    expect(await fila(base.negocio)).toEqual(antes);
  });

  it("el dueño de OTRO negocio no toca las alertas de este; sin membresía no escribe nada", async () => {
    const antes = await fila(base.negocio);
    // Contexto con un negocio donde el usuario no es miembro.
    const r = await guardarPreferenciasPanel(
      base.db,
      { usuarioId: base.otro, negocioId: base.negocio },
      { senaRecibida: false, algoAndaMal: false },
    );
    expect(r).toEqual({ ok: false, codigo: "solo_owner" });
    expect(await fila(base.negocio)).toEqual(antes);
    // En el suyo sí puede, y no afecta al primero.
    expect(await guardarPreferenciasPanel(base.db, otro(), { senaRecibida: false })).toEqual({
      ok: true,
    });
    expect((await fila(base.negocio2))?.sena_recibida).toBe(false);
    expect(await fila(base.negocio)).toEqual(antes);
    expect(
      await pedirCodigoPanel(
        base.db,
        { usuarioId: base.otro, negocioId: base.negocio },
        {
          encolar: async () => {
            throw new Error("no debería encolar");
          },
        },
      ),
    ).toMatchObject({ ok: false });
  });
});

describe("alertas: celular del dueño (S6)", () => {
  it("normaliza el número argentino a E.164 y lo muestra solo al dueño", async () => {
    expect(await guardarCelularPanel(base.db, owner(), "011 15 5555-0000")).toEqual({ ok: true });
    expect((await fila(base.negocio))?.celular_dueno).toBe("+5491155550000");
    const v = await leerAlertasPanel(base.db, owner());
    expect(v.celular).toBe("+5491155550000");
    expect(v.celularVerificado).toBe(false);
    const s = await leerAlertasPanel(base.db, staff());
    expect(s.celular).toBeNull();
    expect(s.celularVerificadoAt).toBeNull();
  });

  it("un número inválido se rechaza sin cambiar el guardado", async () => {
    for (const malo of ["", "123", "abc", "+1 202 555 0100", "<script>"]) {
      expect(await guardarCelularPanel(base.db, owner(), malo)).toEqual({
        ok: false,
        codigo: "celular_invalido",
      });
    }
    expect((await fila(base.negocio))?.celular_dueno).toBe("+5491155550000");
  });
});

describe("alertas: verificación del celular (S6)", () => {
  const encolados: unknown[] = [];
  const encolar = async (p: unknown) => void encolados.push(p);
  const esperar = () =>
    base.admin.query(
      "update alertas_negocio set codigo_pedido_at = now() - interval '2 minutes' where negocio_id = $1",
      [base.negocio],
    );
  const celular = "+5491155550000";

  it("sin celular cargado no se puede pedir el código", async () => {
    const r = await pedirCodigoPanel(base.db, otro(), { encolar });
    expect(r).toEqual({ ok: false, codigo: "sin_celular" });
    expect(encolados).toEqual([]);
  });

  it("el staff no pide ni confirma: solo_owner y no se encola nada", async () => {
    expect(await pedirCodigoPanel(base.db, staff(), { encolar })).toEqual({
      ok: false,
      codigo: "solo_owner",
    });
    expect(await confirmarCodigoPanel(base.db, staff(), "123456")).toEqual({
      ok: false,
      codigo: "solo_owner",
    });
    expect(encolados).toEqual([]);
  });

  it("pedir registra el pedido y encola SOLO ids (nunca el código, el hash ni el celular)", async () => {
    const r = await pedirCodigoPanel(base.db, owner(), { encolar });
    expect(r).toEqual({ ok: true });
    expect(encolados).toHaveLength(1);
    const p = encolados[0] as Record<string, string>;
    expect(Object.keys(p).sort()).toEqual(["negocioId", "pedidoId"]);
    expect(p.negocioId).toBe(base.negocio);
    expect(p.pedidoId).toBe((await fila(base.negocio))?.codigo_pedido_id);
    expect(JSON.stringify(p)).not.toContain(celular);
  });

  it("pedir de nuevo enseguida: demasiado_pronto, y no se encola otro", async () => {
    const r = await pedirCodigoPanel(base.db, owner(), { encolar });
    expect(r).toEqual({ ok: false, codigo: "demasiado_pronto" });
    expect(encolados).toHaveLength(1);
  });

  it("si la cola falla (Redis caído) avisa que reintente, sin lanzar ni exponer el error", async () => {
    await esperar();
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const r = await pedirCodigoPanel(base.db, owner(), {
      encolar: async () => {
        throw new Error("ECONNREFUSED redis://secreto:6379");
      },
    });
    expect(r).toEqual({ ok: false, codigo: "cola_no_disponible" });
    expect(JSON.stringify(r)).not.toContain("redis");
    expect(JSON.stringify(log.mock.calls)).not.toContain("secreto");
    expect(mensajeAlertas("cola_no_disponible")?.texto).toMatch(/probá de nuevo/i);
  });

  it("confirmar: código incorrecto cuenta intentos; el correcto verifica; el código nunca aparece en la respuesta ni en los logs", async () => {
    await esperar();
    expect(await pedirCodigoPanel(base.db, owner(), { encolar })).toEqual({ ok: true });
    const bien = "482913";
    const mal = "111111";
    // Lo que haría el worker: guardar el HMAC del código generado.
    await base.admin.query(
      "update alertas_negocio set codigo_hash = $2, codigo_expira_at = now() + interval '10 minutes', codigo_intentos = 0 where negocio_id = $1",
      [base.negocio, hashDeCodigoVerificacion(base.negocio, celular, bien)],
    );
    const consola = [
      vi.spyOn(console, "log").mockImplementation(() => {}),
      vi.spyOn(console, "error").mockImplementation(() => {}),
      vi.spyOn(console, "warn").mockImplementation(() => {}),
      vi.spyOn(console, "info").mockImplementation(() => {}),
    ];
    const w = await confirmarCodigoPanel(base.db, owner(), mal);
    expect(w).toEqual({ ok: false, codigo: "codigo_incorrecto", intentosRestantes: 4 });
    expect(JSON.stringify(w)).not.toContain(mal);
    expect((await leerAlertasPanel(base.db, owner())).celularVerificado).toBe(false);
    const ok = await confirmarCodigoPanel(
      base.db,
      owner(),
      ` ${bien.slice(0, 3)} ${bien.slice(3)} `,
    );
    expect(ok).toEqual({ ok: true });
    expect(JSON.stringify(ok)).not.toContain(bien);
    for (const c of consola) expect(JSON.stringify(c.mock.calls)).not.toContain(bien);
    const v = await leerAlertasPanel(base.db, owner());
    expect(v.celularVerificado).toBe(true);
    expect(v.celularVerificadoAt).toBeInstanceOf(Date);
    // El staff ve que está verificado, sin el número.
    const s = await leerAlertasPanel(base.db, staff());
    expect(s).toMatchObject({ celularVerificado: true, celular: null });
  });

  it("ya verificado: no se pide otro código ni se encola", async () => {
    const antes = encolados.length;
    await esperar();
    expect(await pedirCodigoPanel(base.db, owner(), { encolar })).toEqual({
      ok: false,
      codigo: "ya_verificado",
    });
    expect(encolados).toHaveLength(antes);
  });

  it("cambiar el celular reinicia la verificación", async () => {
    expect(await guardarCelularPanel(base.db, owner(), "11 4444-0000")).toEqual({ ok: true });
    const v = await leerAlertasPanel(base.db, owner());
    expect(v).toMatchObject({ celular: "+5491144440000", celularVerificado: false });
    expect(await guardarCelularPanel(base.db, owner(), "11 5555-0000")).toEqual({ ok: true });
  });
});

describe("alertas: confirmar, límites y fallas cerradas", () => {
  const encolar = async () => {};
  const celular = "+5491155550000";
  const poner = (hash: string | null, expira = "now() + interval '10 minutes'", intentos = 0) =>
    base.admin.query(
      `update alertas_negocio set codigo_hash = $2, codigo_expira_at = ${hash ? expira : "null"}, codigo_intentos = $3 where negocio_id = $1`,
      [base.negocio, hash, intentos],
    );

  it("sin código pendiente: sin_codigo", async () => {
    await poner(null);
    expect(await confirmarCodigoPanel(base.db, owner(), "123456")).toEqual({
      ok: false,
      codigo: "sin_codigo",
    });
  });

  it("formato inválido (no son 6 dígitos): se rechaza sin gastar un intento", async () => {
    await poner(hashDeCodigoVerificacion(base.negocio, celular, "654321"));
    for (const malo of ["", "12345", "1234567", "12a456", "<b>1</b>"]) {
      expect(await confirmarCodigoPanel(base.db, owner(), malo)).toEqual({
        ok: false,
        codigo: "codigo_formato",
      });
    }
    expect((await fila(base.negocio))?.codigo_intentos).toBe(0);
  });

  it("vencido: codigo_expirado; 5 fallos: intentos_agotados (aun con el código bueno)", async () => {
    await poner(
      hashDeCodigoVerificacion(base.negocio, celular, "654321"),
      "now() - interval '1 minute'",
    );
    expect(await confirmarCodigoPanel(base.db, owner(), "654321")).toEqual({
      ok: false,
      codigo: "codigo_expirado",
    });
    await poner(hashDeCodigoVerificacion(base.negocio, celular, "654321"));
    for (let i = 4; i >= 0; i--) {
      expect(await confirmarCodigoPanel(base.db, owner(), "000000")).toEqual({
        ok: false,
        codigo: "codigo_incorrecto",
        intentosRestantes: i,
      });
    }
    expect(await confirmarCodigoPanel(base.db, owner(), "654321")).toEqual({
      ok: false,
      codigo: "intentos_agotados",
    });
    expect((await leerAlertasPanel(base.db, owner())).celularVerificado).toBe(false);
  });

  it("límite diario: a los 5 pedidos de 24 h se frena y no se encola", async () => {
    const encolados: unknown[] = [];
    let ok = 0;
    for (let i = 0; i < 6; i++) {
      await base.admin.query(
        "update alertas_negocio set codigo_pedido_at = now() - interval '2 minutes' where negocio_id = $1",
        [base.negocio],
      );
      const r = await pedirCodigoPanel(base.db, owner(), {
        encolar: async (p) => void encolados.push(p),
      });
      if (r.ok) ok++;
      else expect(r.codigo).toBe("limite_diario");
    }
    // Ya hubo 3 pedidos (el primero, el de la cola caída y el de la verificación): quedan 2 hasta el tope de 5.
    expect(ok).toBe(2);
    expect(encolados).toHaveLength(ok);
    const ultimo = await pedirCodigoPanel(base.db, owner(), { encolar });
    expect(ultimo.ok).toBe(false);
  });

  it("producción sin ALERTAS_CODIGO_SECRET falla cerrado: no pide, no encola y no gasta un intento", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("ALERTAS_CODIGO_SECRET", "");
    const encolados: unknown[] = [];
    const antes = await fila(base.negocio);
    expect(
      await pedirCodigoPanel(base.db, owner(), { encolar: async (p) => void encolados.push(p) }),
    ).toEqual({ ok: false, codigo: "secreto_faltante" });
    expect(await confirmarCodigoPanel(base.db, owner(), "123456")).toEqual({
      ok: false,
      codigo: "secreto_faltante",
    });
    expect(encolados).toEqual([]);
    expect(await fila(base.negocio)).toEqual(antes);
    expect(mensajeAlertas("secreto_faltante")?.texto).not.toMatch(/ALERTAS_CODIGO_SECRET/);
  });
});

describe("mensajeAlertas", () => {
  it("cada código tiene su mensaje en español; los desconocidos no", () => {
    for (const c of [
      "guardado",
      "solo_owner",
      "datos_invalidos",
      "celular_invalido",
      "sin_celular",
      "ya_verificado",
      "demasiado_pronto",
      "limite_diario",
      "cola_no_disponible",
      "codigo_enviado",
      "verificado",
      "codigo_incorrecto",
      "codigo_expirado",
      "intentos_agotados",
      "sin_codigo",
      "codigo_formato",
      "secreto_faltante",
      "error",
    ]) {
      expect(mensajeAlertas(c)?.texto.length).toBeGreaterThan(10);
    }
    expect(mensajeAlertas("zzz")).toBeNull();
    expect(mensajeAlertas(undefined)).toBeNull();
    expect(mensajeAlertas("__proto__")).toBeNull();
    expect(mensajeAlertas("codigo_incorrecto", 3)?.texto).toMatch(/3 intentos/);
  });
});
