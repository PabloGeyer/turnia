// biome-ignore-all lint/style/noNonNullAssertion: los tests editan fixtures de tamaño conocido
import { describe, expect, it } from "vitest";
import { configEjemplo } from "./fixtures.js";
import { ConfigNegocioSchema, configVacia } from "./schema.js";

function mensajes(input: unknown): string[] {
  const r = ConfigNegocioSchema.safeParse(input);
  return r.success ? [] : r.error.issues.map((i) => i.message);
}
function conCambio(fn: (c: ReturnType<typeof configEjemplo>) => void) {
  const c = configEjemplo();
  fn(c);
  return c;
}

describe("ConfigNegocioSchema", () => {
  it("acepta la config de ejemplo del README", () => {
    const r = ConfigNegocioSchema.safeParse(configEjemplo());
    expect(r.success).toBe(true);
    if (r.success) expect(r.data).toEqual(configEjemplo());
  });

  it("aplica defaults (zona, margen, seña heredar, activo, francos)", () => {
    const r = ConfigNegocioSchema.parse({
      anticipacion: { minMinutos: 60, maxDias: 30 },
      atiendeFeriados: false,
      sena: { tipo: "ninguna" },
      servicios: [{ clave: "corte", nombre: "Corte", duracionMin: 30, precio: 7000 }],
      profesionales: [{ clave: "ana", nombre: "Ana", servicios: ["corte"] }],
      horarios: {},
      bloqueos: [],
    });
    expect(r.zonaHoraria).toBe("America/Argentina/Buenos_Aires");
    expect(r.sena.reembolsableHastaHoras).toBe(24);
    expect(r.servicios[0]).toMatchObject({ margenMin: 0, sena: { tipo: "heredar" }, activo: true });
    expect(r.profesionales[0]).toMatchObject({ francos: [], activo: true });
  });

  it("configVacia es válida y no tiene servicios", () => {
    const v = configVacia();
    expect(ConfigNegocioSchema.safeParse(v).success).toBe(true);
    expect(v).toMatchObject({
      zonaHoraria: "America/Argentina/Buenos_Aires",
      anticipacion: { minMinutos: 60, maxDias: 30 },
      atiendeFeriados: false,
      sena: { tipo: "ninguna", reembolsableHastaHoras: 24 },
      servicios: [],
      profesionales: [],
      bloqueos: [],
    });
  });

  it("rechaza zona horaria inválida", () => {
    expect(
      mensajes(
        conCambio((c) => {
          c.zonaHoraria = "Marte/Olimpo";
        }),
      ),
    ).toContain(
      "La zona horaria «Marte/Olimpo» no es válida (usá un nombre IANA, por ejemplo America/Argentina/Buenos_Aires)",
    );
  });

  it("rechaza duración no múltiplo de 5 o <= 0", () => {
    const msg = "La duración debe ser un número entero de minutos, mayor a 0 y múltiplo de 5";
    expect(
      mensajes(
        conCambio((c) => {
          c.servicios[0]!.duracionMin = 32;
        }),
      ),
    ).toContain(msg);
    expect(
      mensajes(
        conCambio((c) => {
          c.servicios[0]!.duracionMin = 0;
        }),
      ),
    ).toContain(msg);
  });

  it("rechaza precio negativo o no entero y margen negativo", () => {
    expect(
      mensajes(
        conCambio((c) => {
          c.servicios[0]!.precio = -1;
        }),
      ),
    ).toContain("El precio debe ser un número entero de pesos, mayor o igual a 0");
    expect(
      mensajes(
        conCambio((c) => {
          c.servicios[0]!.precio = 10.5;
        }),
      ),
    ).toContain("El precio debe ser un número entero de pesos, mayor o igual a 0");
    expect(
      mensajes(
        conCambio((c) => {
          c.servicios[0]!.margenMin = -5;
        }),
      ),
    ).toContain("El margen debe ser un número entero de minutos, mayor o igual a 0");
  });

  it("rechaza claves repetidas de servicios y de profesionales", () => {
    expect(
      mensajes(
        conCambio((c) => {
          c.servicios[1]!.clave = "corte";
        }),
      ),
    ).toContain("La clave de servicio «corte» está repetida");
    expect(
      mensajes(
        conCambio((c) => {
          c.profesionales[1]!.clave = "lucas";
        }),
      ),
    ).toContain("La clave de profesional «lucas» está repetida");
  });

  it("rechaza claves que no son slug", () => {
    expect(
      mensajes(
        conCambio((c) => {
          c.servicios[0]!.clave = "Corte Pelo";
        }),
      ),
    ).toContain(
      "La clave debe tener solo minúsculas, números y guiones (por ejemplo «corte-barba»)",
    );
  });

  it("rechaza un profesional con un servicio inexistente", () => {
    expect(
      mensajes(
        conCambio((c) => {
          c.profesionales[0]!.servicios = ["corte", "alisado"];
        }),
      ),
    ).toContain("El profesional «lucas» hace el servicio «alisado», que no existe");
  });

  it("rechaza servicios repetidos dentro de un profesional", () => {
    expect(
      mensajes(
        conCambio((c) => {
          c.profesionales[0]!.servicios = ["corte", "corte"];
        }),
      ),
    ).toContain("El profesional «lucas» tiene el servicio «corte» repetido");
  });

  it("seña del negocio: reglas de valor según tipo (espejo de los CHECK)", () => {
    const sena = (s: Record<string, unknown>) =>
      mensajes(
        conCambio((c) => {
          (c as { sena: unknown }).sena = { reembolsableHastaHoras: 24, ...s };
        }),
      );
    expect(sena({ tipo: "fija" })).toContain("La seña fija necesita un monto mayor a 0");
    expect(sena({ tipo: "fija", valor: 0 })).toContain("La seña fija necesita un monto mayor a 0");
    expect(sena({ tipo: "porcentaje", valor: 0 })).toContain(
      "La seña en porcentaje debe estar entre 1 y 100",
    );
    expect(sena({ tipo: "porcentaje", valor: 101 })).toContain(
      "La seña en porcentaje debe estar entre 1 y 100",
    );
    expect(sena({ tipo: "ninguna", valor: 100 })).toContain(
      "Sin seña no se puede indicar un valor",
    );
    expect(sena({ tipo: "porcentaje", valor: 30 })).toEqual([]);
    expect(sena({ tipo: "ninguna" })).toEqual([]);
  });

  it("seña por servicio: valor requerido/prohibido según tipo", () => {
    const s = (sena: Record<string, unknown>) =>
      mensajes(
        conCambio((c) => {
          (c.servicios[0] as { sena: unknown }).sena = sena;
        }),
      );
    expect(s({ tipo: "heredar", valor: 10 })).toContain(
      "Si el servicio hereda la seña o no lleva, no se puede indicar un valor",
    );
    expect(s({ tipo: "ninguna", valor: 10 })).toContain(
      "Si el servicio hereda la seña o no lleva, no se puede indicar un valor",
    );
    expect(s({ tipo: "fija" })).toContain("La seña fija necesita un monto mayor a 0");
    expect(s({ tipo: "porcentaje", valor: 150 })).toContain(
      "La seña en porcentaje debe estar entre 1 y 100",
    );
    expect(s({ tipo: "porcentaje", valor: 50 })).toEqual([]);
  });

  it("rechaza reembolso negativo y anticipación negativa", () => {
    expect(
      mensajes(
        conCambio((c) => {
          c.sena.reembolsableHastaHoras = -1;
        }),
      ),
    ).toContain("Las horas de reembolso deben ser un número entero mayor o igual a 0");
    expect(
      mensajes(
        conCambio((c) => {
          c.anticipacion.minMinutos = -1;
        }),
      ),
    ).toContain("La anticipación mínima debe ser un número entero de minutos, mayor o igual a 0");
    expect(
      mensajes(
        conCambio((c) => {
          c.anticipacion.maxDias = -1;
        }),
      ),
    ).toContain("La anticipación máxima debe ser un número entero de días, mayor o igual a 0");
  });

  it("rechaza franjas con desde >= hasta o horas mal escritas", () => {
    expect(
      mensajes(
        conCambio((c) => {
          c.horarios.mar = [{ desde: "20:00", hasta: "10:00" }];
        }),
      ),
    ).toContain("La franja 20:00–10:00 es inválida: «desde» tiene que ser anterior a «hasta»");
    expect(
      mensajes(
        conCambio((c) => {
          c.horarios.mar = [{ desde: "10:00", hasta: "10:00" }];
        }),
      ),
    ).toContain("La franja 10:00–10:00 es inválida: «desde» tiene que ser anterior a «hasta»");
    expect(
      mensajes(
        conCambio((c) => {
          c.horarios.mar = [{ desde: "25:00", hasta: "26:00" }];
        }),
      ),
    ).toContain("La hora debe tener formato HH:MM (por ejemplo 09:30)");
  });

  it("acepta turno cortado y rechaza franjas superpuestas en un día", () => {
    expect(
      mensajes(
        conCambio((c) => {
          c.horarios.mar = [
            { desde: "10:00", hasta: "13:00" },
            { desde: "16:00", hasta: "20:00" },
          ];
        }),
      ),
    ).toEqual([]);
    expect(
      mensajes(
        conCambio((c) => {
          c.horarios.mar = [
            { desde: "10:00", hasta: "14:00" },
            { desde: "13:00", hasta: "20:00" },
          ];
        }),
      ),
    ).toContain("Las franjas 10:00–14:00 y 13:00–20:00 del martes se superponen");
  });

  it("valida también los horarios propios del profesional", () => {
    expect(
      mensajes(
        conCambio((c) => {
          c.profesionales[0]!.horarios = {
            lun: [
              { desde: "09:00", hasta: "12:00" },
              { desde: "11:00", hasta: "13:00" },
            ],
          };
        }),
      ),
    ).toContain("Las franjas 09:00–12:00 y 11:00–13:00 del lunes de «lucas» se superponen");
  });

  it("horarios propios del profesional reemplazan los del negocio (válidos)", () => {
    expect(
      mensajes(
        conCambio((c) => {
          c.profesionales[0]!.horarios = { lun: [{ desde: "09:00", hasta: "12:00" }] };
          c.profesionales[0]!.francos = ["mar"];
        }),
      ),
    ).toEqual([]);
  });

  it("rechaza bloqueos con fecha inválida o rango invertido", () => {
    const b = (x: Record<string, unknown>) =>
      mensajes(
        conCambio((c) => {
          c.bloqueos = [{ motivo: "x", ...x } as never];
        }),
      );
    expect(b({ desde: "2026-12-24", hasta: "2026-12-24" })).toEqual([]);
    expect(
      b({ desde: "2026-12-24T14:00", hasta: "2026-12-24T18:00", profesional: "lucas" }),
    ).toEqual([]);
    expect(b({ desde: "24/12/2026", hasta: "2026-12-24" })).toContain(
      "La fecha debe ser AAAA-MM-DD o AAAA-MM-DDTHH:MM (por ejemplo 2026-12-24)",
    );
    expect(b({ desde: "2026-02-30", hasta: "2026-03-01" })).toContain(
      "La fecha debe ser AAAA-MM-DD o AAAA-MM-DDTHH:MM (por ejemplo 2026-12-24)",
    );
    expect(b({ desde: "2026-12-25", hasta: "2026-12-24" })).toContain(
      "El bloqueo termina antes de empezar (2026-12-25 → 2026-12-24)",
    );
    expect(b({ desde: "2026-12-24T18:00", hasta: "2026-12-24T18:00" })).toContain(
      "El bloqueo termina antes de empezar (2026-12-24T18:00 → 2026-12-24T18:00)",
    );
    expect(b({ desde: "2026-12-24", hasta: "2026-12-24T18:00" })).toContain(
      "El bloqueo tiene que usar fechas o fecha y hora en ambos extremos, no mezclados",
    );
  });

  it("rechaza bloqueo de un profesional inexistente", () => {
    expect(
      mensajes(
        conCambio((c) => {
          c.bloqueos = [
            { desde: "2026-12-24", hasta: "2026-12-24", profesional: "nadie", motivo: "x" },
          ];
        }),
      ),
    ).toContain("El bloqueo apunta al profesional «nadie», que no existe");
  });
});
