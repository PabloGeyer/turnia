import { describe, expect, it } from "vitest";
import { crearGroqWhisper } from "./stt-groq.js";
import { ErrorProveedor } from "./tipos.js";

const CLAVE = "gsk-secreta-456";

function fetchFalso(responder: () => Response) {
  const llamadas: { url: string; init: RequestInit }[] = [];
  const f = (async (input: Request | URL | string, init?: RequestInit) => {
    llamadas.push({ url: String(input), init: init ?? {} });
    return responder();
  }) as typeof fetch;
  return { fetch: f, llamadas };
}

describe("crearGroqWhisper", () => {
  it("arma el multipart correcto y devuelve el texto", async () => {
    const { fetch, llamadas } = fetchFalso(() => Response.json({ text: "  hola mundo  " }));
    const stt = crearGroqWhisper({ apiKey: CLAVE, fetch });
    const texto = await stt.transcribir(new Uint8Array([1, 2, 3]), "audio/webm;codecs=opus");
    expect(texto).toBe("hola mundo");
    expect(stt.modo).toBe("real");

    const { url, init } = llamadas[0] as { url: string; init: RequestInit };
    expect(url).toBe("https://api.groq.com/openai/v1/audio/transcriptions");
    expect(init.method).toBe("POST");
    expect((init.headers as Record<string, string>).Authorization).toBe(`Bearer ${CLAVE}`);
    const form = init.body as FormData;
    expect(form.get("model")).toBe("whisper-large-v3-turbo");
    expect(form.get("language")).toBe("es");
    const archivo = form.get("file") as File;
    expect(archivo.name).toBe("audio.webm");
    expect(archivo.size).toBe(3);
  });

  it("rechaza formatos no soportados y audio vacío sin llamar a la red", async () => {
    const { fetch, llamadas } = fetchFalso(() => Response.json({ text: "x" }));
    const stt = crearGroqWhisper({ apiKey: CLAVE, fetch });
    await expect(stt.transcribir(new Uint8Array([1]), "text/plain")).rejects.toThrow(
      "Formato de audio no soportado",
    );
    await expect(stt.transcribir(new Uint8Array(), "audio/webm")).rejects.toThrow("vacío");
    expect(llamadas).toHaveLength(0);
  });

  it("los errores no filtran la clave", async () => {
    const { fetch } = fetchFalso(() => new Response(`bad key ${CLAVE}`, { status: 401 }));
    const err = await crearGroqWhisper({ apiKey: CLAVE, fetch })
      .transcribir(new Uint8Array([1]), "audio/ogg")
      .then(
        () => null,
        (e: unknown) => e,
      );
    expect(err).toBeInstanceOf(ErrorProveedor);
    expect((err as ErrorProveedor).estado).toBe(401);
    expect((err as ErrorProveedor).message).not.toContain(CLAVE);
  });

  it("un fallo de red tampoco filtra la clave", async () => {
    const stt = crearGroqWhisper({
      apiKey: CLAVE,
      fetch: (async () => {
        throw new Error(`socket cerrado con ${CLAVE}`);
      }) as typeof fetch,
    });
    const err = await stt.transcribir(new Uint8Array([1]), "audio/mp4").then(
      () => null,
      (e: unknown) => e,
    );
    expect((err as Error).message).not.toContain(CLAVE);
  });

  it("falla claro si la respuesta no trae texto", async () => {
    const { fetch } = fetchFalso(() => Response.json({ nope: 1 }));
    await expect(
      crearGroqWhisper({ apiKey: CLAVE, fetch }).transcribir(new Uint8Array([1]), "audio/wav"),
    ).rejects.toThrow("respuesta inesperada");
  });
});
