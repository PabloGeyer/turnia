import { describe, expect, it } from "vitest";
import {
  CONFIG_PANEL_POR_DEFECTO,
  getAlertasCodigoSecret,
  getConfigPanel,
  getPlantillasWa,
} from "../config.js";
import { extraerRespuestasBoton } from "../whatsapp/botones.js";
import { codigoDeError } from "./errores.js";
import { parsearPayloadBoton } from "./respuesta-recordatorio.js";

// Fase 6 · T4: configuración del panel, payloads de los botones y códigos de error seguros.

const PROD = { NODE_ENV: "production" };
const ID = "0b6f4a3e-1d2c-4f5a-8b9c-0123456789ab";

describe("ALERTAS_CODIGO_SECRET", () => {
  it("obligatorio en producción (falla cerrado); fuera de producción puede faltar; mínimo 16 caracteres", () => {
    expect(() => getAlertasCodigoSecret(PROD)).toThrow(
      "ALERTAS_CODIGO_SECRET must be set in production",
    );
    expect(() => getAlertasCodigoSecret({ ...PROD, ALERTAS_CODIGO_SECRET: "   " })).toThrow();
    expect(getAlertasCodigoSecret({})).toBeUndefined();
    expect(() => getAlertasCodigoSecret({ ALERTAS_CODIGO_SECRET: "corto" })).toThrow("al menos 16");
    const secreto = "s".repeat(16);
    expect(getAlertasCodigoSecret({ ...PROD, ALERTAS_CODIGO_SECRET: ` ${secreto} ` })).toBe(
      secreto,
    );
  });
});

describe("plantillas del panel", () => {
  it("lee los nombres de WA_TEMPLATE_RECORDATORIO, _VERIFICACION y _ALERTA_*; sin nombre no figuran; el nombre se valida", () => {
    expect(
      getPlantillasWa({
        WA_TEMPLATE_RECORDATORIO: "recordatorio_turno",
        WA_TEMPLATE_VERIFICACION: "codigo_verificacion",
        WA_TEMPLATE_ALERTA_SENA: "alerta_sena",
        WA_TEMPLATE_ALERTA_CANCELADO: "alerta_cancelado",
        WA_TEMPLATE_ALERTA_ALGO_MAL: "alerta_algo_mal",
        WA_TEMPLATE_ALERTA_RESUMEN_DIARIO: "alerta_resumen_diario",
        WA_TEMPLATE_ALERTA_RESUMEN_SEMANAL: "alerta_resumen_semanal",
      }),
    ).toEqual({
      idioma: "es_AR",
      recordatorio: "recordatorio_turno",
      verificacion: "codigo_verificacion",
      alertaSena: "alerta_sena",
      alertaCancelado: "alerta_cancelado",
      alertaAlgoMal: "alerta_algo_mal",
      alertaResumenDiario: "alerta_resumen_diario",
      alertaResumenSemanal: "alerta_resumen_semanal",
    });
    expect(getPlantillasWa({})).toEqual({ idioma: "es_AR" });
    expect(() => getPlantillasWa({ WA_TEMPLATE_RECORDATORIO: "Con Espacios" })).toThrow(
      "WA_TEMPLATE_RECORDATORIO",
    );
  });
});

describe("getConfigPanel", () => {
  it("valores por defecto y enteros positivos", () => {
    expect(getConfigPanel({})).toEqual(CONFIG_PANEL_POR_DEFECTO);
    expect(CONFIG_PANEL_POR_DEFECTO.recordatoriosMs).toBe(5 * 60_000);
    expect(getConfigPanel({ PANEL_ALERTAS_MS: "15000", PANEL_MAX_DUENO_HORA: "10" })).toMatchObject(
      {
        alertasMs: 15000,
        maxDuenoHora: 10,
      },
    );
    expect(() => getConfigPanel({ PANEL_ALERTAS_MS: "0" })).toThrow("PANEL_ALERTAS_MS");
    expect(() => getConfigPanel({ PANEL_RESUMENES_MS: "x" })).toThrow("PANEL_RESUMENES_MS");
    expect(getConfigPanel({ PANEL_LOTE_AUTOCOMPLETAR: "99999" }).loteAutocompletar).toBe(1000);
  });
});

describe("payload de los botones del recordatorio", () => {
  it("rec:c:<turno> = Confirmo, rec:x:<turno> = Cancelar; cualquier otra cosa no es nuestra", () => {
    expect(parsearPayloadBoton(`rec:c:${ID}`)).toEqual({ accion: "confirmo", turnoId: ID });
    expect(parsearPayloadBoton(`rec:x:${ID.toUpperCase()}`)).toEqual({
      accion: "cancelar",
      turnoId: ID,
    });
    for (const malo of [
      "",
      "rec:c:",
      `rec:z:${ID}`,
      `rec:c:${ID}x`,
      `x rec:c:${ID}`,
      "rec:c:no-es-uuid",
      `REC:c:${ID}`,
    ]) {
      expect(parsearPayloadBoton(malo)).toBeNull();
    }
  });
});

describe("extraerRespuestasBoton", () => {
  const sobre = (messages: unknown[]) => ({
    object: "whatsapp_business_account",
    entry: [{ changes: [{ field: "messages", value: { messages } }] }],
  });
  it("lee botones de plantilla (type button) y de mensajes interactivos (button_reply); ignora el resto sin lanzar", () => {
    const r = extraerRespuestasBoton(
      sobre([
        { id: "w1", type: "button", button: { payload: `rec:c:${ID}`, text: "Confirmo" } },
        {
          id: "w2",
          type: "interactive",
          interactive: {
            type: "button_reply",
            button_reply: { id: `rec:x:${ID}`, title: "Cancelar" },
          },
        },
        { id: "w3", type: "text", text: { body: "hola" } },
        {
          id: "w4",
          type: "interactive",
          interactive: { type: "list_reply", list_reply: { id: "x" } },
        },
        { id: "w5", type: "button", button: { text: "sin payload" } },
        { type: "button", button: { payload: "p" } },
        "basura",
        null,
      ]),
    );
    expect([...r.entries()]).toEqual([
      ["w1", { payload: `rec:c:${ID}`, texto: "Confirmo" }],
      ["w2", { payload: `rec:x:${ID}`, texto: "Cancelar" }],
    ]);
    for (const raro of [null, 3, "x", [], {}, { entry: "no" }, { entry: [null, { changes: 4 }] }]) {
      expect(extraerRespuestasBoton(raro).size).toBe(0);
    }
  });
});

describe("codigoDeError", () => {
  it("solo el código corto de un error de dominio; nunca el mensaje", () => {
    expect(
      codigoDeError(Object.assign(new Error("texto con datos"), { codigo: "secreto_faltante" })),
    ).toBe("secreto_faltante");
    expect(codigoDeError(new Error("select * from cliente where telefono = '+54911'"))).toBe(
      "error_interno",
    );
    expect(codigoDeError(Object.assign(new Error("x"), { codigo: "Con Espacios" }))).toBe(
      "error_interno",
    );
    expect(codigoDeError(null)).toBe("error_interno");
  });
});
