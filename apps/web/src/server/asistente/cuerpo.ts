export type CuerpoLeido = { ok: true; bytes: Uint8Array } | { ok: false };

/**
 * Lee el cuerpo del pedido con un tope de bytes: rechaza por `Content-Length` declarado y, si el
 * cuerpo es mayor igual (o no declara largo), cancela la lectura al pasar el límite.
 */
export async function leerCuerpoLimitado(request: Request, maxBytes: number): Promise<CuerpoLeido> {
  const declarado = request.headers.get("content-length");
  if (declarado !== null && Number(declarado) > maxBytes) return { ok: false };
  if (!request.body) return { ok: true, bytes: new Uint8Array(0) };

  const lector = request.body.getReader();
  const partes: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await lector.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await lector.cancel().catch(() => {});
        return { ok: false };
      }
      partes.push(value);
    }
  } catch {
    return { ok: false };
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const p of partes) {
    bytes.set(p, offset);
    offset += p.byteLength;
  }
  return { ok: true, bytes };
}
