import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { generateText, jsonSchema, type ModelMessage, streamText, type ToolSet } from "ai";
import {
  ErrorProveedor,
  type EventoLLM,
  type MensajeLLM,
  ocultarClave,
  type ProveedorLLM,
  type RespuestaLLM,
  type SolicitudLLM,
} from "./tipos.js";

export const DEEPSEEK_URL_BASE = "https://api.deepseek.com";
export const DEEPSEEK_MODELO_POR_DEFECTO = "deepseek-chat";

export interface OpcionesDeepSeek {
  apiKey: string;
  modelo?: string;
  urlBase?: string;
  /** Inyectable para tests; por defecto el `fetch` global. */
  fetch?: typeof globalThis.fetch;
}

function aMensajesSDK(mensajes: MensajeLLM[]): ModelMessage[] {
  return mensajes.map((m): ModelMessage => {
    if (m.rol === "usuario") return { role: "user", content: m.texto };
    if (m.rol === "asistente") {
      return {
        role: "assistant",
        content: [
          ...(m.texto ? [{ type: "text" as const, text: m.texto }] : []),
          ...(m.llamadas ?? []).map((l) => ({
            type: "tool-call" as const,
            toolCallId: l.id,
            toolName: l.nombre,
            input: l.args,
          })),
        ],
      };
    }
    return {
      role: "tool",
      content: m.resultados.map((r) => ({
        type: "tool-result" as const,
        toolCallId: r.id,
        toolName: r.nombre,
        output: { type: "text" as const, value: r.resultado },
      })),
    };
  });
}

/** Herramientas sin `execute` (el modelo solo propone) y sin validación del SDK: valida el asistente con Zod. */
function herramientas(solicitud: SolicitudLLM): ToolSet | undefined {
  if (!solicitud.herramientas?.length) return undefined;
  return Object.fromEntries(
    solicitud.herramientas.map((h) => [
      h.nombre,
      {
        description: h.descripcion,
        inputSchema: jsonSchema(h.parametros as Parameters<typeof jsonSchema>[0]),
      },
    ]),
  ) as ToolSet;
}

/** DeepSeek vía Vercel AI SDK (proveedor compatible con OpenAI). */
export function crearDeepSeek(opciones: OpcionesDeepSeek): ProveedorLLM {
  const { apiKey } = opciones;
  const modeloId = opciones.modelo?.trim() || DEEPSEEK_MODELO_POR_DEFECTO;
  const proveedor = createOpenAICompatible({
    name: "deepseek",
    baseURL: opciones.urlBase ?? DEEPSEEK_URL_BASE,
    apiKey,
    ...(opciones.fetch ? { fetch: opciones.fetch } : {}),
  });
  const modelo = proveedor.chatModel(modeloId);

  const comun = (s: SolicitudLLM) => ({
    model: modelo,
    instructions: s.sistema,
    messages: aMensajesSDK(s.mensajes),
    ...(herramientas(s) ? { tools: herramientas(s) as ToolSet } : {}),
    maxRetries: 1,
    ...(s.signal ? { abortSignal: s.signal } : {}),
  });

  const falla = (e: unknown): ErrorProveedor => {
    if (e instanceof ErrorProveedor) return e;
    const estado =
      typeof e === "object" && e !== null && "statusCode" in e
        ? Number((e as { statusCode: unknown }).statusCode)
        : undefined;
    const detalle = e instanceof Error ? e.message : "error desconocido";
    return new ErrorProveedor(
      "deepseek",
      ocultarClave(`DeepSeek falló${estado ? ` (HTTP ${estado})` : ""}: ${detalle}`, apiKey),
      estado,
    );
  };

  return {
    nombre: "deepseek",
    modo: "real",
    async generar(solicitud): Promise<RespuestaLLM> {
      try {
        const r = await generateText(comun(solicitud));
        return {
          texto: r.text,
          llamadas: r.toolCalls.map((c) => ({
            id: c.toolCallId,
            nombre: c.toolName,
            args: c.input,
          })),
        };
      } catch (e) {
        throw falla(e);
      }
    },
    async *transmitir(solicitud): AsyncIterable<EventoLLM> {
      try {
        const r = streamText({
          ...comun(solicitud),
          onError: () => {
            /* el error también sale por fullStream */
          },
        });
        for await (const parte of r.fullStream) {
          if (parte.type === "text-delta") yield { tipo: "texto", delta: parte.text };
          else if (parte.type === "tool-call") {
            yield {
              tipo: "llamada",
              llamada: { id: parte.toolCallId, nombre: parte.toolName, args: parte.input },
            };
          } else if (parte.type === "error") throw parte.error;
        }
      } catch (e) {
        throw falla(e);
      }
    },
  };
}
