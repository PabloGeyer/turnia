// biome-ignore-all lint/style/noNonNullAssertion: los tests editan fixtures de tamaño conocido
import { describe, expect, it } from "vitest";
import { configEjemplo } from "./fixtures.js";
import { type ConfigNegocio, ConfigNegocioSchema } from "./schema.js";

type Edicion = (c: ConfigNegocio) => void;

function mensajes(fn: Edicion): string[] {
  const c = configEjemplo();
  fn(c);
  const r = ConfigNegocioSchema.safeParse(c);
  return r.success ? [] : r.error.issues.map((i) => i.message);
}

/** Máximo aceptado y máximo + 1 rechazado con el mensaje esperado. */
function limite(nombre: string, maximo: Edicion, excedido: Edicion, mensaje: string) {
  it(nombre, () => {
    expect(mensajes(maximo)).toEqual([]);
    expect(mensajes(excedido)).toContain(mensaje);
  });
}

const servicio = (c: ConfigNegocio) => c.servicios[0]!;
const profesional = (c: ConfigNegocio) => c.profesionales[0]!;

describe("límites de ConfigNegocioSchema", () => {
  limite(
    "precio ≤ 10.000.000",
    (c) => {
      servicio(c).precio = 10_000_000;
    },
    (c) => {
      servicio(c).precio = 10_000_001;
    },
    "El precio no puede superar $10.000.000",
  );
  limite(
    "duración ≤ 1440 minutos",
    (c) => {
      servicio(c).duracionMin = 1440;
    },
    (c) => {
      servicio(c).duracionMin = 1445;
    },
    "La duración no puede superar los 1440 minutos (24 h)",
  );
  limite(
    "margen ≤ 240 minutos",
    (c) => {
      servicio(c).margenMin = 240;
    },
    (c) => {
      servicio(c).margenMin = 241;
    },
    "El margen no puede superar los 240 minutos",
  );
  limite(
    "seña fija del negocio ≤ 10.000.000",
    (c) => {
      c.sena = { tipo: "fija", valor: 10_000_000, reembolsableHastaHoras: 24 };
    },
    (c) => {
      c.sena = { tipo: "fija", valor: 10_000_001, reembolsableHastaHoras: 24 };
    },
    "La seña fija no puede superar $10.000.000",
  );
  limite(
    "seña fija del servicio ≤ 10.000.000",
    (c) => {
      servicio(c).sena = { tipo: "fija", valor: 10_000_000 };
    },
    (c) => {
      servicio(c).sena = { tipo: "fija", valor: 10_000_001 };
    },
    "La seña fija no puede superar $10.000.000",
  );
  limite(
    "anticipación mínima ≤ 10080 minutos",
    (c) => {
      c.anticipacion.minMinutos = 10_080;
    },
    (c) => {
      c.anticipacion.minMinutos = 10_081;
    },
    "La anticipación mínima no puede superar los 10080 minutos (7 días)",
  );
  limite(
    "anticipación máxima ≤ 365 días",
    (c) => {
      c.anticipacion.maxDias = 365;
    },
    (c) => {
      c.anticipacion.maxDias = 366;
    },
    "La anticipación máxima no puede superar los 365 días",
  );
  limite(
    "horas de reembolso ≤ 720",
    (c) => {
      c.sena.reembolsableHastaHoras = 720;
    },
    (c) => {
      c.sena.reembolsableHastaHoras = 721;
    },
    "Las horas de reembolso no pueden superar las 720",
  );
  limite(
    "nombre de servicio ≤ 80 caracteres",
    (c) => {
      servicio(c).nombre = "a".repeat(80);
    },
    (c) => {
      servicio(c).nombre = "a".repeat(81);
    },
    "El nombre no puede superar los 80 caracteres",
  );
  limite(
    "nombre de profesional ≤ 80 caracteres",
    (c) => {
      profesional(c).nombre = "a".repeat(80);
    },
    (c) => {
      profesional(c).nombre = "a".repeat(81);
    },
    "El nombre no puede superar los 80 caracteres",
  );
  limite(
    "clave de servicio ≤ 80 caracteres",
    (c) => {
      const clave = "a".repeat(80);
      servicio(c).clave = clave;
      for (const p of c.profesionales)
        p.servicios = p.servicios.map((s) => (s === "corte" ? clave : s));
    },
    (c) => {
      const clave = "a".repeat(81);
      servicio(c).clave = clave;
      for (const p of c.profesionales)
        p.servicios = p.servicios.map((s) => (s === "corte" ? clave : s));
    },
    "La clave no puede superar los 80 caracteres",
  );
  limite(
    "clave de profesional ≤ 80 caracteres",
    (c) => {
      profesional(c).clave = "a".repeat(80);
    },
    (c) => {
      profesional(c).clave = "a".repeat(81);
    },
    "La clave no puede superar los 80 caracteres",
  );
  limite(
    "motivo de bloqueo ≤ 200 caracteres",
    (c) => {
      c.bloqueos = [{ desde: "2030-02-01", hasta: "2030-02-01", motivo: "m".repeat(200) }];
    },
    (c) => {
      c.bloqueos = [{ desde: "2030-02-01", hasta: "2030-02-01", motivo: "m".repeat(201) }];
    },
    "El motivo no puede superar los 200 caracteres",
  );
  limite(
    "hasta 100 servicios",
    (c) => {
      c.servicios = Array.from({ length: 100 }, (_, i) => ({ ...servicio(c), clave: `s${i}` }));
      for (const p of c.profesionales) p.servicios = ["s0"];
    },
    (c) => {
      c.servicios = Array.from({ length: 101 }, (_, i) => ({ ...servicio(c), clave: `s${i}` }));
      for (const p of c.profesionales) p.servicios = ["s0"];
    },
    "Se pueden configurar hasta 100 servicios",
  );
  limite(
    "hasta 50 profesionales",
    (c) => {
      c.profesionales = Array.from({ length: 50 }, (_, i) => ({
        ...profesional(c),
        clave: `p${i}`,
      }));
    },
    (c) => {
      c.profesionales = Array.from({ length: 51 }, (_, i) => ({
        ...profesional(c),
        clave: `p${i}`,
      }));
    },
    "Se pueden configurar hasta 50 profesionales",
  );
  limite(
    "hasta 500 bloqueos",
    (c) => {
      c.bloqueos = Array.from({ length: 500 }, (_, i) => ({
        desde: `2030-01-01T00:${String(i % 60).padStart(2, "0")}`,
        hasta: `2030-01-01T01:${String(i % 60).padStart(2, "0")}`,
        motivo: String(i),
      }));
    },
    (c) => {
      c.bloqueos = Array.from({ length: 501 }, (_, i) => ({
        desde: "2030-01-01",
        hasta: "2030-01-01",
        motivo: String(i),
      }));
    },
    "Se pueden configurar hasta 500 bloqueos",
  );

  describe("caracteres de control", () => {
    const MSG = "El texto no puede tener caracteres de control";
    const casos: [string, Edicion][] = [
      [
        "nombre de servicio",
        (c) => {
          servicio(c).nombre = "Cor\u0000te";
        },
      ],
      [
        "nombre de profesional",
        (c) => {
          profesional(c).nombre = "An\na";
        },
      ],
      [
        "motivo de bloqueo",
        (c) => {
          c.bloqueos = [{ desde: "2030-02-01", hasta: "2030-02-01", motivo: "x\u0007y" }];
        },
      ],
    ];
    for (const [nombre, fn] of casos) {
      it(`rechaza NUL, saltos y BEL en ${nombre}`, () => {
        expect(mensajes(fn)).toContain(MSG);
      });
    }
    it("acepta tildes, ñ y emojis", () => {
      expect(
        mensajes((c) => {
          servicio(c).nombre = "Peluquería Ñandú 💈";
        }),
      ).toEqual([]);
    });
  });
});
