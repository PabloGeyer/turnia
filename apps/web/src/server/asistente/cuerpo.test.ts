import { describe, expect, it } from "vitest";
import { leerCuerpoLimitado } from "./cuerpo";

function pedido(partes: Uint8Array[], headers: Record<string, string> = {}): Request {
  let i = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(c) {
      const p = partes[i++];
      if (p) c.enqueue(p);
      else c.close();
    },
  });
  return new Request("http://x.test/", {
    method: "POST",
    body,
    headers,
    duplex: "half",
  } as RequestInit);
}
const bytes = (n: number) => new Uint8Array(n).fill(97);

describe("leerCuerpoLimitado", () => {
  it("lee un cuerpo dentro del límite", async () => {
    const r = await leerCuerpoLimitado(pedido([bytes(5), bytes(5)]), 10);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.bytes.byteLength).toBe(10);
  });
  it("corta al pasar el límite sin leer el resto", async () => {
    let leidos = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(c) {
        leidos++;
        c.enqueue(bytes(1000));
      },
    });
    const req = new Request("http://x.test/", {
      method: "POST",
      body,
      duplex: "half",
    } as RequestInit);
    const r = await leerCuerpoLimitado(req, 2500);
    expect(r.ok).toBe(false);
    expect(leidos).toBeLessThan(10);
  });
  it("rechaza de entrada por Content-Length declarado", async () => {
    const r = await leerCuerpoLimitado(pedido([bytes(1)], { "content-length": "999999" }), 100);
    expect(r.ok).toBe(false);
  });
  it("sin cuerpo devuelve vacío", async () => {
    const r = await leerCuerpoLimitado(new Request("http://x.test/", { method: "POST" }), 10);
    expect(r).toMatchObject({ ok: true });
  });
});
