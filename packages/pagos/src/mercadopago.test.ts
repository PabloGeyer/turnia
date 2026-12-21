import { describe, expect, it, vi } from "vitest";
import { crearMercadoPago } from "./mercadopago.js";
import { generarPkce } from "./pkce.js";
import { ErrorPagos } from "./tipos.js";

const SECRET = "secreto-cliente-xyz";
const TOKEN = "APP_USR-token-del-comerciante";
const REFRESH = "TG-refresh-123";

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function montar(respuesta: () => Response | Promise<Response>, timeoutMs?: number) {
  const fetchMock = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => respuesta());
  const mp = crearMercadoPago({
    clientId: "cid-1",
    clientSecret: SECRET,
    fetch: fetchMock as unknown as typeof fetch,
    ...(timeoutMs ? { timeoutMs } : {}),
  });
  const llamada = () => {
    const [url, init] = fetchMock.mock.calls[0] ?? [];
    return {
      url: String(url),
      init: init as RequestInit,
      headers: (init?.headers ?? {}) as Record<string, string>,
    };
  };
  return { mp, fetchMock, llamada };
}

const tokenOk = {
  access_token: "A",
  refresh_token: "R",
  expires_in: 15552000,
  user_id: 123456,
  scope: "offline_access read write",
  token_type: "Bearer",
};

describe("OAuth", () => {
  it("urlAutorizacion arma la URL de MP con state (S2)", () => {
    const { mp } = montar(() => json({}));
    const u = new URL(
      mp.urlAutorizacion({ clientId: "cid-1", redirectUri: "https://app.test/cb", state: "st-1" }),
    );
    expect(`${u.origin}${u.pathname}`).toBe("https://auth.mercadopago.com/authorization");
    expect(Object.fromEntries(u.searchParams)).toEqual({
      client_id: "cid-1",
      response_type: "code",
      platform_id: "mp",
      state: "st-1",
      redirect_uri: "https://app.test/cb",
    });
  });

  it("urlAutorizacion agrega PKCE S256 si se pasa codeChallenge", () => {
    const { mp } = montar(() => json({}));
    const { codeChallenge } = generarPkce();
    const u = new URL(
      mp.urlAutorizacion({ clientId: "c", redirectUri: "https://a/cb", state: "s", codeChallenge }),
    );
    expect(u.searchParams.get("code_challenge")).toBe(codeChallenge);
    expect(u.searchParams.get("code_challenge_method")).toBe("S256");
  });

  it("generarPkce: el challenge es el SHA-256 base64url del verifier", async () => {
    const { codeVerifier, codeChallenge } = generarPkce();
    const h = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(codeVerifier));
    expect(Buffer.from(h).toString("base64url")).toBe(codeChallenge);
  });

  it("intercambiarCodigo: POST /oauth/token con credenciales y devuelve tokens", async () => {
    const { mp, llamada } = montar(() => json(tokenOk));
    const t = await mp.intercambiarCodigo({
      code: "TG-code",
      redirectUri: "https://app.test/cb",
      codeVerifier: "ver",
    });
    expect(t).toEqual({
      accessToken: "A",
      refreshToken: "R",
      expiraEn: 15552000,
      mpUserId: "123456",
      scope: "offline_access read write",
    });
    const { url, init, headers } = llamada();
    expect(url).toBe("https://api.mercadopago.com/oauth/token");
    expect(init.method).toBe("POST");
    expect(headers["Content-Type"]).toBe("application/json");
    expect(JSON.parse(String(init.body))).toEqual({
      client_id: "cid-1",
      client_secret: SECRET,
      grant_type: "authorization_code",
      code: "TG-code",
      redirect_uri: "https://app.test/cb",
      code_verifier: "ver",
    });
  });

  it("refrescarToken: grant_type refresh_token", async () => {
    const { mp, llamada } = montar(() => json(tokenOk));
    await mp.refrescarToken({ refreshToken: REFRESH });
    expect(JSON.parse(String(llamada().init.body))).toEqual({
      client_id: "cid-1",
      client_secret: SECRET,
      grant_type: "refresh_token",
      refresh_token: REFRESH,
    });
  });

  it("respuesta de tokens sin refresh_token → respuesta_invalida", async () => {
    const { mp } = montar(() => json({ access_token: "A", expires_in: 1, user_id: 1 }));
    await expect(mp.refrescarToken({ refreshToken: REFRESH })).rejects.toMatchObject({
      codigo: "respuesta_invalida",
    });
  });
});

const link = {
  accessToken: TOKEN,
  turnoId: "t-1",
  negocioNombre: "Barbería Don Juan",
  servicio: "Corte",
  monto: 3000,
  venceAt: new Date("2026-01-10T15:30:00.000Z"),
  notificationUrl: "https://app.test/api/webhooks/mp",
  externalReference: "turno:t-1",
  idempotencyKey: "idem-1",
};

describe("crearLinkDePago", () => {
  it("POST /checkout/preferences con headers, external_reference, vencimiento y sin comisión (S5, S9)", async () => {
    const { mp, llamada } = montar(() =>
      json(
        {
          id: "pref-1",
          init_point: "https://www.mercadopago.com.ar/checkout/v1/redirect?pref_id=pref-1",
        },
        201,
      ),
    );
    const r = await mp.crearLinkDePago(link);
    expect(r).toEqual({
      preferenciaId: "pref-1",
      url: "https://www.mercadopago.com.ar/checkout/v1/redirect?pref_id=pref-1",
    });
    const { url, init, headers } = llamada();
    expect(url).toBe("https://api.mercadopago.com/checkout/preferences");
    expect(init.method).toBe("POST");
    expect(headers.Authorization).toBe(`Bearer ${TOKEN}`);
    expect(headers["X-Idempotency-Key"]).toBe("idem-1");
    const body = JSON.parse(String(init.body));
    expect(body).toMatchObject({
      external_reference: "turno:t-1",
      notification_url: "https://app.test/api/webhooks/mp",
      expires: true,
      expiration_date_to: "2026-01-10T15:30:00.000Z",
    });
    expect(body.items).toEqual([
      {
        id: "t-1",
        title: "Seña: Corte en Barbería Don Juan",
        quantity: 1,
        unit_price: 3000,
        currency_id: "ARS",
      },
    ]);
    expect(JSON.stringify(body)).not.toContain("marketplace_fee");
    expect(JSON.stringify(body)).not.toContain(SECRET);
  });

  it("sin init_point → respuesta_invalida", async () => {
    const { mp } = montar(() => json({ id: "pref-1" }));
    await expect(mp.crearLinkDePago(link)).rejects.toMatchObject({ codigo: "respuesta_invalida" });
  });
});

describe("consultarPago", () => {
  it("GET /v1/payments/{id} con Bearer y mapea el estado", async () => {
    const { mp, llamada } = montar(() =>
      json({
        id: 987,
        status: "approved",
        transaction_amount: 3000,
        external_reference: "turno:t-1",
        date_approved: "2026-01-10T15:00:00.000-03:00",
      }),
    );
    const p = await mp.consultarPago({ accessToken: TOKEN, paymentId: "987" });
    expect(p).toEqual({
      id: "987",
      estado: "aprobado",
      monto: 3000,
      externalReference: "turno:t-1",
      fechaAprobacion: new Date("2026-01-10T18:00:00.000Z"),
    });
    const { url, init, headers } = llamada();
    expect(url).toBe("https://api.mercadopago.com/v1/payments/987");
    expect(init.method).toBe("GET");
    expect(headers.Authorization).toBe(`Bearer ${TOKEN}`);
    expect(init.body).toBeUndefined();
  });

  it.each([
    ["pending", "pendiente"],
    ["in_process", "pendiente"],
    ["rejected", "rechazado"],
    ["cancelled", "cancelado"],
    ["refunded", "reembolsado"],
    ["charged_back", "contracargo"],
  ])("status %s → %s", async (status, esperado) => {
    const { mp } = montar(() => json({ id: 1, status, transaction_amount: 10 }));
    const p = await mp.consultarPago({ accessToken: TOKEN, paymentId: "1" });
    expect(p.estado).toBe(esperado);
    expect(p.externalReference).toBeNull();
    expect(p.fechaAprobacion).toBeNull();
  });

  it("status desconocido, JSON roto o forma inválida → respuesta_invalida", async () => {
    for (const r of [
      () => json({ id: 1, status: "raro", transaction_amount: 1 }),
      () => new Response("<html>no json</html>", { status: 200 }),
      () => json({ id: 1, status: "approved" }),
      () => json({ id: 1, status: "approved", transaction_amount: 1, date_approved: "ayer" }),
    ]) {
      const { mp } = montar(r);
      await expect(mp.consultarPago({ accessToken: TOKEN, paymentId: "1" })).rejects.toMatchObject({
        codigo: "respuesta_invalida",
      });
    }
  });

  it("escapa el paymentId en la ruta", async () => {
    const { mp, llamada } = montar(() =>
      json({ id: 1, status: "approved", transaction_amount: 1 }),
    );
    await mp.consultarPago({ accessToken: TOKEN, paymentId: "../x?y" });
    expect(llamada().url).toBe("https://api.mercadopago.com/v1/payments/..%2Fx%3Fy");
  });
});

describe("reembolsar", () => {
  it("POST /v1/payments/{id}/refunds con idempotency key y sin body (reembolso total)", async () => {
    const { mp, llamada } = montar(() =>
      json({ id: 555, payment_id: 987, status: "approved" }, 201),
    );
    const r = await mp.reembolsar({
      accessToken: TOKEN,
      paymentId: "987",
      idempotencyKey: "idem-r",
    });
    expect(r).toEqual({ reembolsoId: "555", estado: "aprobado" });
    const { url, init, headers } = llamada();
    expect(url).toBe("https://api.mercadopago.com/v1/payments/987/refunds");
    expect(init.method).toBe("POST");
    expect(headers.Authorization).toBe(`Bearer ${TOKEN}`);
    expect(headers["X-Idempotency-Key"]).toBe("idem-r");
    expect(init.body).toBeUndefined();
  });

  it("status distinto de approved/rejected queda pendiente", async () => {
    const { mp } = montar(() => json({ id: 1, status: "in_process" }));
    expect(
      (await mp.reembolsar({ accessToken: TOKEN, paymentId: "1", idempotencyKey: "k" })).estado,
    ).toBe("pendiente");
  });

  it("respuesta sin id → respuesta_invalida", async () => {
    const { mp } = montar(() => json({}));
    await expect(
      mp.reembolsar({ accessToken: TOKEN, paymentId: "1", idempotencyKey: "k" }),
    ).rejects.toMatchObject({ codigo: "respuesta_invalida" });
  });
});

describe("mapeo de errores", () => {
  it.each([
    [401, "token_invalido"],
    [403, "token_invalido"],
    [404, "no_encontrado"],
    [429, "rate_limit"],
    [400, "rechazado"],
    [500, "red"],
    [503, "red"],
  ])("HTTP %i → %s", async (status, codigo) => {
    const { mp } = montar(() => json({ message: `detalle con ${TOKEN} y ${SECRET}` }, status));
    const e = await mp.consultarPago({ accessToken: TOKEN, paymentId: "1" }).catch((x) => x);
    expect(e).toBeInstanceOf(ErrorPagos);
    expect(e.codigo).toBe(codigo);
    expect(e.status).toBe(status);
  });

  it("error de red → red, sin filtrar secretos del error original", async () => {
    const { mp } = montar(() => {
      throw new TypeError(`fetch failed Bearer ${TOKEN} ${SECRET}`);
    });
    const e = await mp.refrescarToken({ refreshToken: REFRESH }).catch((x) => x);
    expect(e.codigo).toBe("red");
    expect(e.message).not.toContain(TOKEN);
    expect(e.message).not.toContain(SECRET);
  });

  it("timeout → red", async () => {
    const fetchMock = vi.fn(
      (_u: unknown, init?: RequestInit) =>
        new Promise<Response>((_res, rej) => {
          init?.signal?.addEventListener("abort", () => rej(init.signal?.reason));
        }),
    );
    const mp = crearMercadoPago({
      clientId: "c",
      clientSecret: SECRET,
      fetch: fetchMock as unknown as typeof fetch,
      timeoutMs: 20,
    });
    const e = await mp.consultarPago({ accessToken: TOKEN, paymentId: "1" }).catch((x) => x);
    expect(e).toBeInstanceOf(ErrorPagos);
    expect(e.codigo).toBe("red");
    expect(e.message).toContain("a tiempo");
  });

  it("pasa una señal de timeout (10 s por defecto)", async () => {
    const { mp, llamada } = montar(() =>
      json({ id: 1, status: "approved", transaction_amount: 1 }),
    );
    await mp.consultarPago({ accessToken: TOKEN, paymentId: "1" });
    expect(llamada().init.signal).toBeInstanceOf(AbortSignal);
  });

  it("ningún mensaje de error contiene tokens, secreto ni cuerpo de respuesta", async () => {
    const mensajes: string[] = [];
    for (const status of [400, 401, 404, 429, 500]) {
      const { mp } = montar(() => json({ message: `cuerpo-secreto ${TOKEN}` }, status));
      const e = await mp
        .reembolsar({ accessToken: TOKEN, paymentId: "1", idempotencyKey: "k" })
        .catch((x) => x);
      mensajes.push(e.message, String(e.stack ?? ""));
    }
    const { mp } = montar(() => json({ access_token: TOKEN }));
    const e = await mp
      .intercambiarCodigo({ code: "c", redirectUri: "https://a/cb" })
      .catch((x) => x);
    mensajes.push(e.message);
    for (const m of mensajes) {
      expect(m).not.toContain(TOKEN);
      expect(m).not.toContain(SECRET);
      expect(m).not.toContain("cuerpo-secreto");
    }
  });
});
