import { crearProveedorWhatsAppDesdeEnv } from "@turnia/whatsapp";
import { describe, expect, it } from "vitest";
import { configSdkDesdeEnv, idsFalsosDe, prepararNumeroFalso } from "./runtime";

describe("configSdkDesdeEnv", () => {
  it("exige App ID y configuración de Embedded Signup numéricos; falla cerrado si falta algo", () => {
    expect(configSdkDesdeEnv({})).toBeNull();
    expect(configSdkDesdeEnv({ WA_APP_ID: "123" })).toBeNull();
    expect(configSdkDesdeEnv({ WA_APP_ID: "abc", WA_EMBEDDED_SIGNUP_CONFIG_ID: "9" })).toBeNull();
    expect(configSdkDesdeEnv({ WA_APP_ID: "123", WA_EMBEDDED_SIGNUP_CONFIG_ID: "9" })).toEqual({
      appId: "123",
      configId: "9",
      graphVersion: "v23.0",
    });
    expect(
      configSdkDesdeEnv({
        WA_APP_ID: "1",
        WA_EMBEDDED_SIGNUP_CONFIG_ID: "2",
        WA_GRAPH_VERSION: "v24.0",
      })?.graphVersion,
    ).toBe("v24.0");
    expect(
      configSdkDesdeEnv({
        WA_APP_ID: "1",
        WA_EMBEDDED_SIGNUP_CONFIG_ID: "2",
        WA_GRAPH_VERSION: "x",
      })?.graphVersion,
    ).toBe("v23.0");
  });

  it("nunca expone el app secret", () => {
    const c = configSdkDesdeEnv({
      WA_APP_ID: "1",
      WA_APP_SECRET: "secreto",
      WA_EMBEDDED_SIGNUP_CONFIG_ID: "2",
    });
    expect(JSON.stringify(c)).not.toContain("secreto");
  });
});

describe("modo simulado", () => {
  const N = "0b9a7a52-6c0b-4f0e-9d6e-5a4f6f0f1a11";
  it("ids numéricos y distintos por negocio, aceptados por wa_cuenta", () => {
    const a = idsFalsosDe(N);
    expect(a.phoneNumberId).toMatch(/^[0-9]{1,32}$/);
    expect(a.wabaId).toMatch(/^[0-9]{1,32}$/);
    expect(idsFalsosDe("1b9a7a52-6c0b-4f0e-9d6e-5a4f6f0f1a11").phoneNumberId).not.toBe(
      a.phoneNumberId,
    );
  });

  it("solo prepara el número con el proveedor falso", async () => {
    const falso = crearProveedorWhatsAppDesdeEnv({});
    const ids = prepararNumeroFalso(falso, N);
    expect(ids).not.toBeNull();
    const numeros = await falso.proveedor.obtenerNumeros({ accessToken: "t", wabaId: "1" });
    expect(numeros.map((n) => n.id)).toEqual([ids?.phoneNumberId]);
    const real = crearProveedorWhatsAppDesdeEnv({ WA_APP_ID: "1", WA_APP_SECRET: "s" });
    expect(prepararNumeroFalso(real, N)).toBeNull();
  });
});
