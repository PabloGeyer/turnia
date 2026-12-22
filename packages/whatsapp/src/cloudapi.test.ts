import { describe, expect, it, vi } from "vitest";
import { crearWhatsAppCloudApi } from "./cloudapi.js";
import { ErrorWhatsApp } from "./tipos.js";

const SECRET = "app-secret-xyz";
const TOKEN = "EAAB-token-del-negocio";
const PHONE = "1056789012345";

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function montar(
  respuestas: Array<() => Response | Promise<Response>>,
  extra: Record<string, unknown> = {},
) {
  let i = 0;
  const fetchMock = vi.fn(async (_u: string | URL | Request, _init?: RequestInit) => {
    const r = respuestas[Math.min(i++, respuestas.length - 1)];
    if (!r) throw new Error("sin respuesta");
    return r();
  });
  const wa = crearWhatsAppCloudApi({
    appId: "app-1",
    appSecret: SECRET,
    fetch: fetchMock as unknown as typeof fetch,
    ...extra,
  });
  const llamada = (n = 0) => {
    const [url, init] = fetchMock.mock.calls[n] ?? [];
    return {
      url: String(url),
      method: init?.method,
      headers: (init?.headers ?? {}) as Record<string, string>,
      body: typeof init?.body === "string" ? init.body : undefined,
      signal: init?.signal,
    };
  };
  return { wa, fetchMock, llamada };
}

const envioOk = {
  messaging_product: "whatsapp",
  contacts: [{ wa_id: "5491100000000" }],
  messages: [{ id: "wamid.AAA" }],
};
const errMeta = (code: number, status = 400) =>
  json(
    { error: { message: `detalle con ${TOKEN}`, type: "OAuthException", code, fbtrace_id: "x" } },
    status,
  );

async function fallo(p: Promise<unknown>): Promise<ErrorWhatsApp> {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(ErrorWhatsApp);
    return e as ErrorWhatsApp;
  }
  throw new Error("no falló");
}

describe("enviarTexto", () => {
  it("POST /{phone}/messages con Bearer y cuerpo de texto", async () => {
    const { wa, llamada } = montar([() => json(envioOk)]);
    const r = await wa.enviarTexto({
      accessToken: TOKEN,
      phoneNumberId: PHONE,
      para: "5491155556666",
      texto: "Hola",
    });
    expect(r).toEqual({ waMessageId: "wamid.AAA" });
    const l = llamada();
    expect(l.url).toBe(`https://graph.facebook.com/v23.0/${PHONE}/messages`);
    expect(l.method).toBe("POST");
    expect(l.headers.Authorization).toBe(`Bearer ${TOKEN}`);
    expect(l.headers["Content-Type"]).toBe("application/json");
    expect(l.signal).toBeInstanceOf(AbortSignal);
    expect(JSON.parse(l.body ?? "")).toEqual({
      messaging_product: "whatsapp",
      recipient_type: "individual",
      to: "5491155556666",
      type: "text",
      text: { body: "Hola", preview_url: false },
    });
  });

  it("usa responderA como context y respeta graphVersion", async () => {
    const { wa, llamada } = montar([() => json(envioOk)], { graphVersion: "v25.0" });
    await wa.enviarTexto({
      accessToken: TOKEN,
      phoneNumberId: PHONE,
      para: "5491155556666",
      texto: "x",
      responderA: "wamid.PREV",
    });
    expect(llamada().url).toContain("/v25.0/");
    expect(JSON.parse(llamada().body ?? "").context).toEqual({ message_id: "wamid.PREV" });
  });

  it("rechaza destino con formato inválido sin llamar a la red", async () => {
    const { wa, fetchMock } = montar([() => json(envioOk)]);
    const e = await fallo(
      wa.enviarTexto({ accessToken: TOKEN, phoneNumberId: PHONE, para: "+54 911", texto: "x" }),
    );
    expect(e.codigo).toBe("numero_invalido");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("rechaza phoneNumberId con path traversal", async () => {
    const { wa, fetchMock } = montar([() => json(envioOk)]);
    await fallo(
      wa.enviarTexto({
        accessToken: TOKEN,
        phoneNumberId: "../me",
        para: "5491155556666",
        texto: "x",
      }),
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("respuesta sin messages → respuesta_invalida", async () => {
    const { wa } = montar([() => json({ messages: [] })]);
    const e = await fallo(
      wa.enviarTexto({
        accessToken: TOKEN,
        phoneNumberId: PHONE,
        para: "5491155556666",
        texto: "x",
      }),
    );
    expect(e.codigo).toBe("respuesta_invalida");
  });

  it("JSON roto → respuesta_invalida", async () => {
    const { wa } = montar([() => new Response("<html>", { status: 200 })]);
    const e = await fallo(
      wa.enviarTexto({
        accessToken: TOKEN,
        phoneNumberId: PHONE,
        para: "5491155556666",
        texto: "x",
      }),
    );
    expect(e.codigo).toBe("respuesta_invalida");
  });
});

describe("enviarPlantilla", () => {
  it("manda template con idioma es_AR por defecto y componentes", async () => {
    const { wa, llamada } = montar([() => json(envioOk)]);
    const componentes = [
      { type: "body" as const, parameters: [{ type: "text" as const, text: "Ana" }] },
    ];
    const r = await wa.enviarPlantilla({
      accessToken: TOKEN,
      phoneNumberId: PHONE,
      para: "5491155556666",
      nombre: "recordatorio",
      componentes,
    });
    expect(r.waMessageId).toBe("wamid.AAA");
    expect(llamada().url).toBe(`https://graph.facebook.com/v23.0/${PHONE}/messages`);
    expect(JSON.parse(llamada().body ?? "")).toEqual({
      messaging_product: "whatsapp",
      recipient_type: "individual",
      to: "5491155556666",
      type: "template",
      template: { name: "recordatorio", language: { code: "es_AR" }, components: componentes },
    });
  });

  it("sin componentes omite components", async () => {
    const { wa, llamada } = montar([() => json(envioOk)]);
    await wa.enviarPlantilla({
      accessToken: TOKEN,
      phoneNumberId: PHONE,
      para: "5491155556666",
      nombre: "hola",
      idioma: "es",
    });
    expect(JSON.parse(llamada().body ?? "").template).toEqual({
      name: "hola",
      language: { code: "es" },
    });
  });
});

describe("marcarLeido", () => {
  it("POST status read", async () => {
    const { wa, llamada } = montar([() => json({ success: true })]);
    await wa.marcarLeido({ accessToken: TOKEN, phoneNumberId: PHONE, waMessageId: "wamid.IN" });
    expect(llamada().url).toBe(`https://graph.facebook.com/v23.0/${PHONE}/messages`);
    expect(llamada().headers.Authorization).toBe(`Bearer ${TOKEN}`);
    expect(JSON.parse(llamada().body ?? "")).toEqual({
      messaging_product: "whatsapp",
      status: "read",
      message_id: "wamid.IN",
    });
  });

  it("success distinto de true → respuesta_invalida", async () => {
    const { wa } = montar([() => json({ success: false })]);
    const e = await fallo(
      wa.marcarLeido({ accessToken: TOKEN, phoneNumberId: PHONE, waMessageId: "w" }),
    );
    expect(e.codigo).toBe("respuesta_invalida");
  });
});

describe("mapeo de errores", () => {
  const input = { accessToken: TOKEN, phoneNumberId: PHONE, para: "5491155556666", texto: "x" };
  it.each([
    [131047, 400, "fuera_de_ventana"],
    [190, 401, "token_invalido"],
    [131056, 400, "rate_limit"],
    [80007, 400, "rate_limit"],
    [131026, 400, "numero_invalido"],
    [132001, 404, "plantilla_invalida"],
    [132000, 400, "plantilla_invalida"],
  ] as const)("código Meta %i (HTTP %i) → %s", async (code, status, esperado) => {
    const { wa } = montar([() => errMeta(code, status)]);
    const e = await fallo(wa.enviarTexto(input));
    expect(e.codigo).toBe(esperado);
    expect(e.codigoMeta).toBe(code);
    expect(e.status).toBe(status);
  });

  it.each([
    [401, "token_invalido"],
    [403, "token_invalido"],
    [429, "rate_limit"],
    [500, "red"],
    [503, "red"],
    [400, "respuesta_invalida"],
  ] as const)("HTTP %i sin cuerpo Meta → %s", async (status, esperado) => {
    const { wa } = montar([() => new Response("", { status })]);
    expect((await fallo(wa.enviarTexto(input))).codigo).toBe(esperado);
  });

  it("fallo de fetch → red", async () => {
    const { wa } = montar([() => Promise.reject(new TypeError(`fetch failed ${TOKEN}`))]);
    const e = await fallo(wa.enviarTexto(input));
    expect(e.codigo).toBe("red");
    expect(e.message).not.toContain(TOKEN);
  });

  it("timeout → red", async () => {
    // emulamos el rechazo que haría fetch al abortar el signal
    const fetchReal = vi.fn(
      (_u: unknown, init?: RequestInit) =>
        new Promise<Response>((_res, rej) => {
          init?.signal?.addEventListener("abort", () => rej(init.signal?.reason));
        }),
    );
    const wa2 = crearWhatsAppCloudApi({
      appId: "a",
      appSecret: SECRET,
      fetch: fetchReal as unknown as typeof fetch,
      timeoutMs: 20,
    });
    const e = await fallo(wa2.enviarTexto(input));
    expect(e.codigo).toBe("red");
    expect(e.message).toMatch(/a tiempo/);
  });

  it("los mensajes de error nunca incluyen token, secret, número ni cuerpo", async () => {
    const { wa } = montar([() => errMeta(131047)]);
    const e = await fallo(wa.enviarTexto(input));
    for (const s of [TOKEN, SECRET, "5491155556666", "detalle"]) expect(e.message).not.toContain(s);
    expect(JSON.stringify(e)).not.toContain(TOKEN);
  });
});

describe("descargarMedia", () => {
  const meta = (extra = {}) =>
    json({
      url: "https://lookaside.fbsbx.com/whatsapp_business/attachments/?mid=1",
      mime_type: "audio/ogg",
      file_size: 5,
      ...extra,
    });
  const archivo = (bytes: Uint8Array, headers: Record<string, string> = {}) =>
    new Response(bytes, { status: 200, headers });

  it("GET /{media-id} y luego GET de la url, ambos con Bearer", async () => {
    const { wa, llamada } = montar([() => meta(), () => archivo(new Uint8Array([1, 2, 3, 4, 5]))]);
    const r = await wa.descargarMedia({ accessToken: TOKEN, mediaId: "777", maxBytes: 100 });
    expect([...r.bytes]).toEqual([1, 2, 3, 4, 5]);
    expect(r.mime).toBe("audio/ogg");
    expect(llamada(0).url).toBe("https://graph.facebook.com/v23.0/777");
    expect(llamada(0).method).toBe("GET");
    expect(llamada(0).headers.Authorization).toBe(`Bearer ${TOKEN}`);
    expect(llamada(1).url).toBe("https://lookaside.fbsbx.com/whatsapp_business/attachments/?mid=1");
    expect(llamada(1).method).toBe("GET");
    expect(llamada(1).headers.Authorization).toBe(`Bearer ${TOKEN}`);
  });

  it.each([
    "http://lookaside.fbsbx.com/whatsapp_business/attachments/?mid=1",
    "https://evil.example/audio.ogg",
    "https://lookaside.fbsbx.com.evil.example/a",
    "https://evilfbcdn.net/a",
    "https://fbcdn.net.evil.example/a",
    "https://lookaside.fbsbx.com@evil.example/a",
    "https://user:pass@lookaside.fbsbx.com/a",
    "https://lookaside.fbsbx.com:8443/a",
    "https://127.0.0.1/a",
    "ftp://lookaside.fbsbx.com/a",
  ])("no manda el token a una url de media fuera de Meta: %s", async (url) => {
    const { wa, fetchMock } = montar([() => meta({ url })]);
    const e = await fallo(wa.descargarMedia({ accessToken: TOKEN, mediaId: "777", maxBytes: 100 }));
    expect(e.codigo).toBe("respuesta_invalida");
    expect(fetchMock).toHaveBeenCalledTimes(1); // solo el GET a Graph
    expect(e.message).not.toContain(TOKEN);
    expect(e.message).not.toContain("evil");
    expect(JSON.stringify(e)).not.toContain(TOKEN);
  });

  it.each([
    "https://lookaside.fbsbx.com/whatsapp_business/attachments/?mid=1&ext=2&hash=3",
    "https://scontent.xx.fbcdn.net/v/t1/a.ogg",
    "https://mmg.whatsapp.net/v/t62/a.enc",
  ])("acepta hosts de Meta: %s", async (url) => {
    const { wa, llamada } = montar([() => meta({ url }), () => archivo(new Uint8Array([1]))]);
    const r = await wa.descargarMedia({ accessToken: TOKEN, mediaId: "777", maxBytes: 100 });
    expect([...r.bytes]).toEqual([1]);
    expect(llamada(1).url).toBe(url);
  });

  it("acepta file_size como string numérico y lo respeta", async () => {
    const ok = montar([() => meta({ file_size: "5" }), () => archivo(new Uint8Array(5))]);
    expect(
      (await ok.wa.descargarMedia({ accessToken: TOKEN, mediaId: "777", maxBytes: 100 })).bytes,
    ).toHaveLength(5);
    const grande = montar([() => meta({ file_size: "500" })]);
    const e = await fallo(
      grande.wa.descargarMedia({ accessToken: TOKEN, mediaId: "777", maxBytes: 100 }),
    );
    expect(e.codigo).toBe("media_demasiado_grande");
    expect(grande.fetchMock).toHaveBeenCalledTimes(1);
  });

  it("file_size inválido (negativo o no numérico) es respuesta_invalida", async () => {
    for (const file_size of ["-1", "abc", -5]) {
      const { wa } = montar([() => meta({ file_size })]);
      const e = await fallo(
        wa.descargarMedia({ accessToken: TOKEN, mediaId: "777", maxBytes: 100 }),
      );
      expect(e.codigo, String(file_size)).toBe("respuesta_invalida");
    }
  });

  it("file_size declarado > maxBytes: no descarga", async () => {
    const { wa, fetchMock } = montar([() => meta({ file_size: 500 })]);
    const e = await fallo(wa.descargarMedia({ accessToken: TOKEN, mediaId: "777", maxBytes: 100 }));
    expect(e.codigo).toBe("media_demasiado_grande");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("content-length > maxBytes → media_demasiado_grande", async () => {
    const { wa } = montar([
      () => meta({ file_size: undefined }),
      () => archivo(new Uint8Array(10), { "content-length": "9999" }),
    ]);
    expect(
      (await fallo(wa.descargarMedia({ accessToken: TOKEN, mediaId: "777", maxBytes: 100 })))
        .codigo,
    ).toBe("media_demasiado_grande");
  });

  it("corta el stream apenas se excede maxBytes aunque los headers mientan", async () => {
    let leidos = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(c) {
        leidos += 10;
        c.enqueue(new Uint8Array(10));
        if (leidos >= 10_000) c.close();
      },
    });
    const { wa } = montar([
      () => meta({ file_size: 1 }),
      () => new Response(stream, { status: 200 }),
    ]);
    const e = await fallo(wa.descargarMedia({ accessToken: TOKEN, mediaId: "777", maxBytes: 35 }));
    expect(e.codigo).toBe("media_demasiado_grande");
    expect(leidos).toBeLessThan(200);
  });

  it("exactamente maxBytes es válido", async () => {
    const { wa } = montar([
      () => meta({ file_size: undefined }),
      () => archivo(new Uint8Array(100)),
    ]);
    expect(
      (await wa.descargarMedia({ accessToken: TOKEN, mediaId: "777", maxBytes: 100 })).bytes
        .byteLength,
    ).toBe(100);
  });

  it("metadatos inválidos (sin url) → respuesta_invalida; mediaId malo no llama", async () => {
    const { wa, fetchMock } = montar([() => json({ mime_type: "audio/ogg" })]);
    expect(
      (await fallo(wa.descargarMedia({ accessToken: TOKEN, mediaId: "777", maxBytes: 1 }))).codigo,
    ).toBe("respuesta_invalida");
    fetchMock.mockClear();
    await fallo(wa.descargarMedia({ accessToken: TOKEN, mediaId: "1/../x", maxBytes: 1 }));
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("HTTP 401 al bajar el archivo → token_invalido", async () => {
    const { wa } = montar([() => meta(), () => new Response("", { status: 401 })]);
    expect(
      (await fallo(wa.descargarMedia({ accessToken: TOKEN, mediaId: "777", maxBytes: 100 })))
        .codigo,
    ).toBe("token_invalido");
  });
});

describe("Embedded Signup", () => {
  it("intercambiarCodigo: POST /oauth/access_token con app id/secret en el cuerpo (no en la URL)", async () => {
    const { wa, llamada } = montar([
      () => json({ access_token: "BIZ-TOKEN", token_type: "bearer", expires_in: 5184000 }),
    ]);
    const r = await wa.intercambiarCodigo({ code: "codigo-es" });
    expect(r).toEqual({ accessToken: "BIZ-TOKEN", expiraEn: 5184000 });
    const l = llamada();
    expect(l.url).toBe("https://graph.facebook.com/v23.0/oauth/access_token");
    expect(l.url).not.toContain(SECRET);
    expect(l.method).toBe("POST");
    expect(l.headers["Content-Type"]).toBe("application/x-www-form-urlencoded");
    const p = new URLSearchParams(l.body);
    expect(p.get("client_id")).toBe("app-1");
    expect(p.get("client_secret")).toBe(SECRET);
    expect(p.get("code")).toBe("codigo-es");
  });

  it("intercambiarCodigo: sin expires_in → null; rechazo no filtra el secret", async () => {
    const ok = montar([() => json({ access_token: "T" })]);
    expect((await ok.wa.intercambiarCodigo({ code: "c" })).expiraEn).toBeNull();
    const mal = montar([() => errMeta(100)]);
    const e = await fallo(mal.wa.intercambiarCodigo({ code: "c" }));
    expect(e.message).not.toContain(SECRET);
    const raro = montar([() => json({ nope: 1 })]);
    expect((await fallo(raro.wa.intercambiarCodigo({ code: "c" }))).codigo).toBe(
      "respuesta_invalida",
    );
  });

  it("obtenerNumeros: GET /{waba}/phone_numbers y normaliza", async () => {
    const { wa, llamada } = montar([
      () =>
        json({
          data: [
            {
              id: "1",
              display_phone_number: "+54 9 11 5555-6666",
              verified_name: "Barbería",
              quality_rating: "GREEN",
            },
            { id: "2", display_phone_number: "+54 9 11 1" },
          ],
        }),
    ]);
    const r = await wa.obtenerNumeros({ accessToken: TOKEN, wabaId: "9988" });
    expect(r).toEqual([
      {
        id: "1",
        numeroVisible: "+54 9 11 5555-6666",
        nombreVerificado: "Barbería",
        calidad: "GREEN",
      },
      { id: "2", numeroVisible: "+54 9 11 1", nombreVerificado: null, calidad: null },
    ]);
    expect(llamada().url).toContain("/v23.0/9988/phone_numbers?fields=");
    expect(llamada().method).toBe("GET");
    expect(llamada().headers.Authorization).toBe(`Bearer ${TOKEN}`);
  });

  it("obtenerNumeros: forma inválida → respuesta_invalida", async () => {
    const { wa } = montar([() => json({ data: [{ display_phone_number: "x" }] })]);
    expect((await fallo(wa.obtenerNumeros({ accessToken: TOKEN, wabaId: "9988" }))).codigo).toBe(
      "respuesta_invalida",
    );
  });

  it("suscribirApp: POST /{waba}/subscribed_apps", async () => {
    const { wa, llamada } = montar([() => json({ success: true })]);
    await wa.suscribirApp({ accessToken: TOKEN, wabaId: "9988" });
    expect(llamada().url).toBe("https://graph.facebook.com/v23.0/9988/subscribed_apps");
    expect(llamada().method).toBe("POST");
    expect(llamada().headers.Authorization).toBe(`Bearer ${TOKEN}`);
  });

  it("registrarNumero: POST /{phone}/register con pin", async () => {
    const { wa, llamada } = montar([() => json({ success: true })]);
    await wa.registrarNumero({ accessToken: TOKEN, phoneNumberId: PHONE, pin: "123456" });
    expect(llamada().url).toBe(`https://graph.facebook.com/v23.0/${PHONE}/register`);
    expect(JSON.parse(llamada().body ?? "")).toEqual({
      messaging_product: "whatsapp",
      pin: "123456",
    });
  });

  it("registrarNumero: el error no incluye el pin", async () => {
    const { wa } = montar([() => errMeta(100)]);
    const e = await fallo(
      wa.registrarNumero({ accessToken: TOKEN, phoneNumberId: PHONE, pin: "123456" }),
    );
    expect(e.message).not.toContain("123456");
  });
});
