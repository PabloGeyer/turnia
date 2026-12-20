import { describe, expect, it } from "vitest";
import { crearDeepSeek } from "./llm-deepseek.js";
import { ErrorProveedor, type EventoLLM } from "./tipos.js";

const CLAVE = "sk-secreta-123";

interface Captura {
  url: string;
  headers: Headers;
  body: Record<string, unknown>;
}

function fetchFalso(responder: () => Response): { fetch: typeof fetch; capturas: Captura[] } {
  const capturas: Captura[] = [];
  const f = (async (input: Request | URL | string, init?: RequestInit) => {
    capturas.push({
      url: String(input),
      headers: new Headers(init?.headers),
      body: JSON.parse(String(init?.body)),
    });
    return responder();
  }) as typeof fetch;
  return { fetch: f, capturas };
}

const json = (cuerpo: unknown, status = 200) =>
  new Response(JSON.stringify(cuerpo), {
    status,
    headers: { "content-type": "application/json" },
  });

const completion = (message: Record<string, unknown>, finish = "stop") => ({
  id: "c1",
  object: "chat.completion",
  created: 1,
  model: "deepseek-chat",
  choices: [{ index: 0, message: { role: "assistant", ...message }, finish_reason: finish }],
  usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
});

const solicitud = {
  sistema: "SISTEMA",
  mensajes: [{ rol: "usuario" as const, texto: "hola" }],
  herramientas: [
    {
      nombre: "proponerCambios",
      descripcion: "Propone",
      parametros: { type: "object", properties: { x: { type: "string" } } },
    },
  ],
};

describe("crearDeepSeek", () => {
  it("arma el request correcto: URL, bearer, modelo, system, mensajes y tools", async () => {
    const { fetch, capturas } = fetchFalso(() => json(completion({ content: "Hola" })));
    const llm = crearDeepSeek({ apiKey: CLAVE, fetch });
    const r = await llm.generar(solicitud);
    expect(r).toEqual({ texto: "Hola", llamadas: [] });
    expect(llm.modo).toBe("real");

    const c = capturas[0] as Captura;
    expect(c.url).toBe("https://api.deepseek.com/chat/completions");
    expect(c.headers.get("authorization")).toBe(`Bearer ${CLAVE}`);
    expect(c.body.model).toBe("deepseek-chat");
    const msgs = c.body.messages as { role: string; content: string }[];
    expect(msgs[0]).toMatchObject({ role: "system", content: "SISTEMA" });
    expect(msgs[1]).toMatchObject({ role: "user", content: "hola" });
    const tools = c.body.tools as { type: string; function: { name: string } }[];
    expect(tools).toHaveLength(1);
    expect(tools[0]?.function.name).toBe("proponerCambios");
  });

  it("usa el modelo configurado", async () => {
    const { fetch, capturas } = fetchFalso(() => json(completion({ content: "ok" })));
    await crearDeepSeek({ apiKey: CLAVE, modelo: "deepseek-reasoner", fetch }).generar(solicitud);
    expect(capturas[0]?.body.model).toBe("deepseek-reasoner");
  });

  it("devuelve las llamadas a herramientas sin ejecutarlas", async () => {
    const { fetch } = fetchFalso(() =>
      json(
        completion(
          {
            content: null,
            tool_calls: [
              {
                id: "call_1",
                type: "function",
                function: { name: "proponerCambios", arguments: '{"x":"y"}' },
              },
            ],
          },
          "tool_calls",
        ),
      ),
    );
    const r = await crearDeepSeek({ apiKey: CLAVE, fetch }).generar(solicitud);
    expect(r.llamadas).toEqual([{ id: "call_1", nombre: "proponerCambios", args: { x: "y" } }]);
  });

  it("reenvía el historial con llamadas y resultados de herramienta", async () => {
    const { fetch, capturas } = fetchFalso(() => json(completion({ content: "ok" })));
    await crearDeepSeek({ apiKey: CLAVE, fetch }).generar({
      ...solicitud,
      mensajes: [
        { rol: "usuario", texto: "hola" },
        {
          rol: "asistente",
          texto: "",
          llamadas: [{ id: "call_1", nombre: "proponerCambios", args: { x: "y" } }],
        },
        {
          rol: "herramienta",
          resultados: [{ id: "call_1", nombre: "proponerCambios", resultado: "error de prueba" }],
        },
      ],
    });
    const msgs = capturas[0]?.body.messages as Record<string, unknown>[];
    expect(msgs.map((m) => m.role)).toEqual(["system", "user", "assistant", "tool"]);
    expect(msgs[3]).toMatchObject({ tool_call_id: "call_1", content: "error de prueba" });
  });

  it("los errores HTTP no filtran la clave", async () => {
    const { fetch } = fetchFalso(() =>
      json({ error: { message: `Incorrect API key provided: ${CLAVE}` } }, 401),
    );
    const llm = crearDeepSeek({ apiKey: CLAVE, fetch });
    const err = await llm.generar(solicitud).then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(ErrorProveedor);
    const e = err as ErrorProveedor;
    expect(e.estado).toBe(401);
    expect(e.message).not.toContain(CLAVE);
    expect(JSON.stringify(e)).not.toContain(CLAVE);
    expect(String(e.stack)).not.toContain(CLAVE);
  });

  it("transmite el texto en deltas y las llamadas al final", async () => {
    const chunk = (delta: Record<string, unknown>, finish: string | null = null) =>
      `data: ${JSON.stringify({
        id: "c1",
        object: "chat.completion.chunk",
        created: 1,
        model: "deepseek-chat",
        choices: [{ index: 0, delta, finish_reason: finish }],
      })}\n\n`;
    const sse =
      chunk({ role: "assistant", content: "Hola " }) +
      chunk({ content: "che" }) +
      chunk(
        {
          tool_calls: [
            {
              index: 0,
              id: "call_9",
              type: "function",
              function: { name: "proponerCambios", arguments: '{"x":"z"}' },
            },
          ],
        },
        "tool_calls",
      ) +
      "data: [DONE]\n\n";
    const { fetch, capturas } = fetchFalso(
      () => new Response(sse, { headers: { "content-type": "text/event-stream" } }),
    );
    const eventos: EventoLLM[] = [];
    for await (const ev of crearDeepSeek({ apiKey: CLAVE, fetch }).transmitir(solicitud)) {
      eventos.push(ev);
    }
    expect(capturas[0]?.body.stream).toBe(true);
    const texto = eventos.flatMap((e) => (e.tipo === "texto" ? [e.delta] : [])).join("");
    expect(texto).toBe("Hola che");
    expect(eventos.filter((e) => e.tipo === "llamada")).toEqual([
      {
        tipo: "llamada",
        llamada: { id: "call_9", nombre: "proponerCambios", args: { x: "z" } },
      },
    ]);
  });
});
