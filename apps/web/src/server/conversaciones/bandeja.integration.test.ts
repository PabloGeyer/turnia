import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type BasePrueba, crearBasePrueba } from "../../test-support/base-datos";
import {
  devolverAlBotPanel,
  listarBandeja,
  mensajeBandeja,
  obtenerConversacionPanel,
  responderPanel,
  tomarPanel,
} from "./bandeja";

let base: BasePrueba;
const AHORA = new Date("2026-03-10T15:00:00Z");
const hace = (h: number) => new Date(AHORA.getTime() - h * 3600_000);

let convA: string; // negocio, ventana abierta, en bot
let convB: string; // negocio, ventana cerrada, derivada
let convC: string; // negocio2
const HTML = `<script>alert("x")</script> <b>negrita</b> &amp;`;

beforeAll(async () => {
  base = await crearBasePrueba();
  const sembrar = async (
    negocio: string,
    tel: string,
    nombre: string,
    ultimo: Date,
    humano: boolean,
  ) => {
    const c = await base.admin.query(
      "insert into cliente (negocio_id, telefono, nombre) values ($1,$2,$3) returning id",
      [negocio, tel, nombre],
    );
    const cv = await base.admin.query(
      `insert into conversacion (negocio_id, cliente_id, ultimo_mensaje_cliente_at) values ($1,$2,$3) returning id`,
      [negocio, c.rows[0].id, ultimo],
    );
    if (humano) {
      await base.admin.query(
        "update conversacion set estado = 'humano', derivada_at = $2, derivada_motivo = 'pidio_persona' where id = $1",
        [cv.rows[0].id, ultimo],
      );
    }
    await base.admin.query(
      `insert into mensaje (conversacion_id, negocio_id, direccion, autor, tipo, contenido, wa_message_id, creado_at)
       values ($1,$2,'entrante','cliente','texto',$3,$4,$5)`,
      [cv.rows[0].id, negocio, HTML, `wamid.${tel}`, ultimo],
    );
    return cv.rows[0].id as string;
  };
  convA = await sembrar(base.negocio, "+5491100000001", "Ana", hace(1), false);
  convB = await sembrar(base.negocio, "+5491100000002", "Beto", hace(30), true);
  convC = await sembrar(base.negocio2, "+5491100000003", "Cami", hace(1), false);
}, 30_000);
afterAll(async () => {
  await base?.cerrar();
});

const ctx = (usuarioId: string, negocioId: string) => ({ usuarioId, negocioId });
const estadoDe = async (id: string) =>
  (await base.admin.query("select estado, tomada_por from conversacion where id = $1", [id]))
    .rows[0];
const personaMsgs = async (id: string) =>
  (
    await base.admin.query(
      "select * from mensaje where conversacion_id = $1 and autor = 'persona'",
      [id],
    )
  ).rows;

describe("bandeja: lectura y aislamiento", () => {
  it("lista las conversaciones del negocio activo (dueño y staff) y resalta las derivadas", async () => {
    for (const u of [base.owner, base.staff]) {
      const l = await listarBandeja(base.db, ctx(u, base.negocio));
      expect(l.map((c) => c.id).sort()).toEqual([convA, convB].sort());
      const b = l.find((c) => c.id === convB);
      expect(b).toMatchObject({ estado: "humano", derivadaMotivo: "pidio_persona" });
      expect(l.find((c) => c.id === convA)?.estado).toBe("bot");
    }
  });

  it("otro negocio no ve las conversaciones ajenas ni puede abrirlas", async () => {
    const l = await listarBandeja(base.db, ctx(base.otro, base.negocio2));
    expect(l.map((c) => c.id)).toEqual([convC]);
    expect(
      await obtenerConversacionPanel(base.db, ctx(base.otro, base.negocio2), convA),
    ).toBeNull();
    // Un usuario que no es miembro del negocio no ve nada aunque lo nombre.
    expect(await listarBandeja(base.db, ctx(base.otro, base.negocio))).toEqual([]);
    expect(await obtenerConversacionPanel(base.db, ctx(base.otro, base.negocio), convA)).toBeNull();
  });

  it("la conversación trae los mensajes como datos sin transformar (el HTML se escapa al renderizar)", async () => {
    const c = await obtenerConversacionPanel(base.db, ctx(base.owner, base.negocio), convA);
    expect(c?.mensajes[0]?.contenido).toBe(HTML);
  });

  it("un id que no es uuid se trata como inexistente", async () => {
    expect(
      await obtenerConversacionPanel(base.db, ctx(base.owner, base.negocio), "no-uuid"),
    ).toBeNull();
  });
});

describe("bandeja: tomar, contestar y devolver", () => {
  it("no se puede contestar sin tomar: nada se guarda ni se encola", async () => {
    const encolados: unknown[] = [];
    const r = await responderPanel(
      base.db,
      ctx(base.staff, base.negocio),
      { conversacionId: convA, contenido: "hola" },
      { ahora: AHORA, encolar: async (p) => void encolados.push(p) },
    );
    expect(r).toEqual({ ok: false, codigo: "no_esta_en_humano" });
    expect(await personaMsgs(convA)).toHaveLength(0);
    expect(encolados).toEqual([]);
  });

  it("otro negocio no puede tomar, contestar ni devolver", async () => {
    const o = ctx(base.otro, base.negocio2);
    expect(await tomarPanel(base.db, o, convA, AHORA)).toMatchObject({
      ok: false,
      codigo: "conversacion_no_encontrada",
    });
    expect(await devolverAlBotPanel(base.db, o, convB)).toMatchObject({
      ok: false,
      codigo: "conversacion_no_encontrada",
    });
    const r = await responderPanel(
      base.db,
      o,
      { conversacionId: convB, contenido: "x" },
      { ahora: AHORA, encolar: async () => {} },
    );
    expect(r).toMatchObject({ ok: false, codigo: "conversacion_no_encontrada" });
    expect((await estadoDe(convA)).estado).toBe("bot");
    expect((await estadoDe(convB)).tomada_por).toBeNull();
  });

  it("con el id de una conversación de OTRO negocio (siendo dueño del propio) las tres acciones dan conversacion_no_encontrada y no escriben ni encolan nada", async () => {
    const cuenta = async () =>
      (await base.admin.query("select count(*)::int as n from mensaje")).rows[0].n as number;
    const antes = await cuenta();
    const estadoAntes = await estadoDe(convC);
    const encolados: unknown[] = [];
    for (const [usuario, negocio, ajena] of [
      [base.owner, base.negocio, convC],
      [base.otro, base.negocio2, convA],
      [base.otro, base.negocio2, convB],
    ] as const) {
      const c = ctx(usuario, negocio);
      expect(await tomarPanel(base.db, c, ajena, AHORA)).toMatchObject({
        ok: false,
        codigo: "conversacion_no_encontrada",
      });
      expect(await devolverAlBotPanel(base.db, c, ajena)).toMatchObject({
        ok: false,
        codigo: "conversacion_no_encontrada",
      });
      expect(
        await responderPanel(
          base.db,
          c,
          { conversacionId: ajena, contenido: "hola" },
          { ahora: AHORA, encolar: async (p) => void encolados.push(p) },
        ),
      ).toMatchObject({ ok: false, codigo: "conversacion_no_encontrada" });
      expect(await obtenerConversacionPanel(base.db, c, ajena)).toBeNull();
    }
    expect(encolados).toEqual([]);
    expect(await cuenta()).toBe(antes);
    expect(await estadoDe(convC)).toEqual(estadoAntes);
  });

  it("el staff toma (el bot se pausa) y otra persona recibe 'ya tomada'", async () => {
    expect(await tomarPanel(base.db, ctx(base.staff, base.negocio), convA, AHORA)).toEqual({
      ok: true,
    });
    expect(await estadoDe(convA)).toMatchObject({ estado: "humano", tomada_por: base.staff });
    const r = await tomarPanel(base.db, ctx(base.owner, base.negocio), convA, AHORA);
    expect(r).toEqual({ ok: false, codigo: "ya_tomada" });
    expect((await estadoDe(convA)).tomada_por).toBe(base.staff);
  });

  it("contesta dentro de la ventana: queda pendiente a nombre de la persona y se encola solo con ids", async () => {
    const encolados: Array<{ negocioId: string; mensajeId: string }> = [];
    const r = await responderPanel(
      base.db,
      ctx(base.staff, base.negocio),
      { conversacionId: convA, contenido: "  Hola Ana, te esperamos  " },
      { ahora: AHORA, encolar: async (p) => void encolados.push(p) },
    );
    expect(r).toEqual({ ok: true, encolado: true });
    const [m] = await personaMsgs(convA);
    expect(m).toMatchObject({
      contenido: "Hola Ana, te esperamos",
      estado_envio: "pendiente",
      usuario_id: base.staff,
      direccion: "saliente",
    });
    expect(encolados).toEqual([{ negocioId: base.negocio, mensajeId: m.id }]);
  });

  it("si la cola falla el mensaje queda guardado (pendiente) y se avisa", async () => {
    const r = await responderPanel(
      base.db,
      ctx(base.staff, base.negocio),
      { conversacionId: convA, contenido: "segundo" },
      {
        ahora: AHORA,
        encolar: async () => {
          throw new Error("redis caído");
        },
      },
    );
    expect(r).toEqual({ ok: true, encolado: false });
    expect(await personaMsgs(convA)).toHaveLength(2);
  });

  it("texto vacío o demasiado largo se rechaza sin guardar ni encolar", async () => {
    const antes = (await personaMsgs(convA)).length;
    const encolados: unknown[] = [];
    const dep = { ahora: AHORA, encolar: async (p: unknown) => void encolados.push(p) };
    const c = ctx(base.staff, base.negocio);
    expect(
      await responderPanel(base.db, c, { conversacionId: convA, contenido: "   " }, dep),
    ).toEqual({ ok: false, codigo: "sin_texto" });
    expect(
      await responderPanel(base.db, c, { conversacionId: convA, contenido: "x".repeat(4097) }, dep),
    ).toEqual({ ok: false, codigo: "texto_largo" });
    expect((await personaMsgs(convA)).length).toBe(antes);
    expect(encolados).toEqual([]);
  });

  it("con la ventana de 24 h cerrada no se envía texto libre y se explica que hace falta una plantilla", async () => {
    expect(await tomarPanel(base.db, ctx(base.owner, base.negocio), convB, AHORA)).toEqual({
      ok: true,
    });
    const encolados: unknown[] = [];
    const r = await responderPanel(
      base.db,
      ctx(base.owner, base.negocio),
      { conversacionId: convB, contenido: "hola, ¿seguís ahí?" },
      { ahora: AHORA, encolar: async (p) => void encolados.push(p) },
    );
    expect(r).toEqual({ ok: false, codigo: "fuera_de_ventana" });
    expect(await personaMsgs(convB)).toHaveLength(0);
    expect(encolados).toEqual([]);
    const msg = mensajeBandeja("fuera_de_ventana");
    expect(msg.tipo).toBe("error");
    expect(msg.texto).toMatch(/24 horas/);
    expect(msg.texto).toMatch(/plantilla/);
  });

  it("devolver al bot: limpia la derivación, el bot retoma y contestar de nuevo falla (carrera bot/persona)", async () => {
    const o = ctx(base.staff, base.negocio);
    expect(await devolverAlBotPanel(base.db, o, convA)).toEqual({ ok: true });
    expect(await estadoDe(convA)).toMatchObject({ estado: "bot", tomada_por: null });
    expect(await devolverAlBotPanel(base.db, o, convA)).toEqual({ ok: false, codigo: "ya_en_bot" });
    const antes = (await personaMsgs(convA)).length;
    const r = await responderPanel(
      base.db,
      o,
      { conversacionId: convA, contenido: "tarde" },
      { ahora: AHORA, encolar: async () => {} },
    );
    expect(r).toEqual({ ok: false, codigo: "no_esta_en_humano" });
    expect((await personaMsgs(convA)).length).toBe(antes);
  });

  it("id inválido → id_invalido sin tocar la base", async () => {
    const c = ctx(base.owner, base.negocio);
    expect(await tomarPanel(base.db, c, "x", AHORA)).toEqual({ ok: false, codigo: "id_invalido" });
    expect(await devolverAlBotPanel(base.db, c, "x")).toEqual({ ok: false, codigo: "id_invalido" });
    expect(
      await responderPanel(
        base.db,
        c,
        { conversacionId: "x", contenido: "a" },
        { ahora: AHORA, encolar: async () => {} },
      ),
    ).toEqual({ ok: false, codigo: "id_invalido" });
  });
});

describe("mensajeBandeja", () => {
  it("todos los códigos tienen un mensaje en español sin datos internos", () => {
    for (const c of [
      "ya_tomada",
      "ya_en_bot",
      "no_esta_en_humano",
      "fuera_de_ventana",
      "conversacion_no_encontrada",
      "sin_acceso",
      "sin_texto",
      "texto_largo",
      "id_invalido",
      "error_base",
      "datos_invalidos",
    ] as const) {
      const m = mensajeBandeja(c);
      expect(m.texto.length).toBeGreaterThan(10);
    }
    expect(mensajeBandeja("lo-que-sea" as never).texto).toMatch(/probá de nuevo/i);
  });
});

describe("presentación de la bandeja", () => {
  it("las derivadas sin dueño van primero, sin reordenar el resto", async () => {
    const { ordenarBandeja, etiquetaMotivo, avisoDeUrl } = await import("./bandeja");
    const l = [
      { id: 1, estado: "bot", tomadaPor: null },
      { id: 2, estado: "humano", tomadaPor: "u" },
      { id: 3, estado: "humano", tomadaPor: null },
      { id: 4, estado: "bot", tomadaPor: null },
    ] as const;
    expect(ordenarBandeja(l).map((c) => c.id)).toEqual([3, 1, 2, 4]);
    expect(etiquetaMotivo("pidio_persona")).toMatch(/pidió/);
    expect(etiquetaMotivo("<script>")).toBe("Derivada a una persona");
    expect(etiquetaMotivo(null)).toBe("Derivada a una persona");
    expect(avisoDeUrl("enviado")?.tipo).toBe("ok");
    expect(avisoDeUrl("fuera_de_ventana")?.texto).toMatch(/plantilla/);
    expect(avisoDeUrl("<img src=x>")).toBeNull();
    expect(avisoDeUrl("constructor")).toBeNull();
  });
});
