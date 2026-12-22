import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { BurbujaMensaje } from "./burbuja";

const base = {
  id: "m1",
  direccion: "entrante" as const,
  autor: "cliente" as const,
  tipo: "texto",
  estadoEnvio: null,
  usuarioId: null,
  creadoAt: new Date("2026-03-10T15:00:00Z"),
};

describe("BurbujaMensaje", () => {
  it("muestra el HTML y el JS de un cliente como texto literal, sin interpretarlos", () => {
    const html = renderToStaticMarkup(
      <BurbujaMensaje
        mensaje={{
          ...base,
          contenido: `<script>alert(1)</script><img src=x onerror="alert(2)"> <b>hola</b>`,
        }}
      />,
    );
    expect(html).not.toContain("<script");
    expect(html).not.toContain("<img");
    expect(html).not.toContain("<b>");
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).toContain("&lt;b&gt;hola&lt;/b&gt;");
    expect(html).not.toContain("dangerouslySetInnerHTML");
  });

  it("conserva los saltos de línea sin HTML y rotula el autor y el tipo", () => {
    const html = renderToStaticMarkup(
      <BurbujaMensaje mensaje={{ ...base, contenido: "línea 1\nlínea 2" }} />,
    );
    expect(html).toContain("white-space:pre-wrap");
    expect(html).toContain("Cliente");
    const audio = renderToStaticMarkup(
      <BurbujaMensaje mensaje={{ ...base, tipo: "audio", contenido: null }} />,
    );
    expect(audio).toMatch(/audio/i);
    const persona = renderToStaticMarkup(
      <BurbujaMensaje
        mensaje={{
          ...base,
          direccion: "saliente",
          autor: "persona",
          estadoEnvio: "pendiente",
          contenido: "ok",
        }}
      />,
    );
    expect(persona).toContain("Vos o tu equipo");
    expect(persona).toMatch(/Enviando/);
  });
});
