import { describe, expect, it } from "vitest";
import { calcularDisponibilidad } from "./index.js";
import { ba, base, corte, franjasDe, horas, prof } from "./test-helpers.test.js";

describe("grilla (S6)", () => {
  it("emite slots cada 15 min alineados a la hora local, el último que entra", () => {
    const h = horas(calcularDisponibilidad(base()));
    expect(h.slice(0, 4)).toEqual(["10:00", "10:15", "10:30", "10:45"]);
    expect(h.at(-1)).toBe("19:30");
    expect(h).toHaveLength(39);
  });

  it("slot: fin = inicio + duración e ids ordenados", () => {
    const [s] = calcularDisponibilidad(base());
    expect(s?.inicio).toEqual(ba("2026-03-02", "10:00"));
    expect(s?.fin).toEqual(ba("2026-03-02", "10:30"));
    expect(s?.profesionalIds).toEqual(["ana"]);
  });

  it("una franja que empieza fuera de grilla arranca en el próximo punto de grilla", () => {
    const r = base({ negocio: { franjas: franjasDe("10:10", "11:00"), anticipacionMinMin: 0 } });
    expect(horas(calcularDisponibilidad(r))).toEqual(["10:15", "10:30"]);
  });

  it("respeta grillaMin configurada", () => {
    const r = base({
      negocio: { franjas: franjasDe("10:00", "11:00"), grillaMin: 30, anticipacionMinMin: 0 },
    });
    expect(horas(calcularDisponibilidad(r))).toEqual(["10:00", "10:30"]);
  });
});

describe("franjas partidas (S5)", () => {
  it("no ofrece horarios en el hueco entre franjas", () => {
    const r = base({
      negocio: {
        franjas: [
          { dia: 1, desde: "10:00", hasta: "13:00" },
          { dia: 1, desde: "16:00", hasta: "20:00" },
        ],
        anticipacionMinMin: 0,
      },
    });
    const h = horas(calcularDisponibilidad(r));
    expect(h).toContain("12:30");
    expect(h).not.toContain("12:45");
    expect(h).not.toContain("14:00");
    expect(h).toContain("16:00");
  });

  it("no ofrece días sin franjas (domingo)", () => {
    const r = base();
    r.consulta = { ...r.consulta, desde: "2026-03-01", hasta: "2026-03-01" };
    expect(calcularDisponibilidad(r)).toEqual([]);
  });
});

describe("profesional: franjas propias y francos (S5)", () => {
  it("las franjas propias reemplazan las del negocio", () => {
    const r = base({ profesionales: [prof("ana", { franjas: franjasDe("14:00", "15:00") })] });
    expect(horas(calcularDisponibilidad(r))).toEqual(["14:00", "14:15", "14:30"]);
  });

  it("franco por fecha excluye al profesional ese día", () => {
    const r = base({ profesionales: [prof("ana", { francos: ["2026-03-02"] }), prof("beto")] });
    const [s] = calcularDisponibilidad(r);
    expect(s?.profesionalIds).toEqual(["beto"]);
  });

  it("franco semanal (día de la semana) excluye al profesional", () => {
    const r = base({ profesionales: [prof("ana", { diasFranco: [1] })] });
    expect(calcularDisponibilidad(r)).toEqual([]);
  });
});

describe("bloqueos (S9)", () => {
  const dia = { desde: "2026-03-02", hasta: "2026-03-02" };

  it("bloqueo del negocio por rango de fechas quita todo el día", () => {
    expect(calcularDisponibilidad(base({ bloqueos: [{ ...dia }] }))).toEqual([]);
  });

  it("bloqueo de negocio por rango horario quita solo esa franja", () => {
    const r = base({
      bloqueos: [{ inicio: ba("2026-03-02", "12:00"), fin: ba("2026-03-02", "13:00") }],
    });
    const h = horas(calcularDisponibilidad(r));
    expect(h).toContain("11:30");
    expect(h).not.toContain("11:45");
    expect(h).not.toContain("12:30");
    expect(h).toContain("13:00");
  });

  it("bloqueo de un profesional no afecta al otro", () => {
    const r = base({
      profesionales: [prof("ana"), prof("beto")],
      bloqueos: [{ profesionalId: "ana", ...dia }],
    });
    const slots = calcularDisponibilidad(r);
    expect(slots.every((s) => s.profesionalIds.join() === "beto")).toBe(true);
    expect(slots.length).toBe(39);
  });
});

describe("feriados (S9)", () => {
  const feriados = ["2026-03-02"];
  it("no se atiende en feriado por defecto", () => {
    expect(calcularDisponibilidad(base({ feriados }))).toEqual([]);
  });
  it("se atiende si atiendeFeriados", () => {
    const r = base({
      feriados,
      negocio: {
        franjas: franjasDe("10:00", "20:00"),
        atiendeFeriados: true,
        anticipacionMinMin: 0,
      },
    });
    expect(calcularDisponibilidad(r).length).toBe(39);
  });
});

describe("el servicio entra en la franja", () => {
  it("no ofrece slots cuyo servicio se pasa del final de la franja", () => {
    const r = base({ servicios: [{ id: "corte", duracionMin: 45 }] });
    expect(horas(calcularDisponibilidad(r)).at(-1)).toBe("19:15");
  });
});

describe("margen (S11)", () => {
  const color = { id: "corte", duracionMin: 30, margenMin: 15 };
  it("el turno visible dura duracionMin, pero el margen debe entrar en la franja", () => {
    const r = base({
      servicios: [color],
      negocio: { franjas: franjasDe("10:00", "11:00"), anticipacionMinMin: 0 },
    });
    const slots = calcularDisponibilidad(r);
    expect(horas(slots)).toEqual(["10:00", "10:15"]);
    expect(slots[0]?.fin).toEqual(ba("2026-03-02", "10:30"));
    expect(horas(slots)).not.toContain("10:45");
  });

  it("un turno ocupado posterior bloquea el slot cuyo margen lo pisa", () => {
    const r = base({
      servicios: [color],
      turnosOcupados: [
        { profesionalId: "ana", inicio: ba("2026-03-02", "11:00"), fin: ba("2026-03-02", "11:30") },
      ],
    });
    const h = horas(calcularDisponibilidad(r));
    expect(h).toContain("10:15"); // 10:15-10:45 + margen hasta 11:00: toca, permitido
    expect(h).not.toContain("10:30"); // el margen llega a 11:15
  });
});

describe("anticipación (S8)", () => {
  const consulta = (ahora: Date) => ({ ...base().consulta, ahora });
  it("mínimo por defecto 60 min: exactamente en el límite se ofrece, un minuto antes no", () => {
    const r = base({ negocio: { franjas: franjasDe("10:00", "20:00") } });
    r.consulta = consulta(ba("2026-03-02", "09:00"));
    expect(horas(calcularDisponibilidad(r))[0]).toBe("10:00");
    r.consulta = consulta(ba("2026-03-02", "09:01"));
    expect(horas(calcularDisponibilidad(r))[0]).toBe("10:15");
  });

  it("máximo por defecto 30 días: exactamente en el límite se ofrece, después no", () => {
    const r = base({ negocio: { franjas: franjasDe("10:00", "20:00", [0, 1, 2, 3, 4, 5, 6]) } });
    r.consulta = {
      ...r.consulta,
      desde: "2026-03-30",
      hasta: "2026-03-31",
      ahora: ba("2026-03-01", "10:00"),
    };
    // límite = 2026-03-31 10:00
    const slots = calcularDisponibilidad(r);
    const ult = slots.at(-1)?.inicio;
    expect(ult).toEqual(ba("2026-03-31", "10:00"));
  });

  it("respeta valores configurados", () => {
    const r = base({
      negocio: {
        franjas: franjasDe("10:00", "20:00"),
        anticipacionMinMin: 120,
        anticipacionMaxDias: 1,
      },
    });
    r.consulta = { ...r.consulta, hasta: "2026-03-03", ahora: ba("2026-03-02", "12:00") };
    const h = horas(calcularDisponibilidad(r));
    expect(h[0]).toBe("14:00");
    // límite máximo = ahora + 1 día = 2026-03-03 12:00 (exacto, incluido)
    expect(calcularDisponibilidad(r).at(-1)?.inicio).toEqual(ba("2026-03-03", "12:00"));
  });
});

describe("turnos ocupados", () => {
  const ocupado = (ini: string, fin: string, id = "ana") => ({
    profesionalId: id,
    inicio: ba("2026-03-02", ini),
    fin: ba("2026-03-02", fin),
  });

  it("bordes: terminar justo cuando empieza otro turno o empezar cuando termina está permitido", () => {
    const h = horas(calcularDisponibilidad(base({ turnosOcupados: [ocupado("11:00", "12:00")] })));
    expect(h).toContain("10:30"); // 10:30-11:00 toca el inicio
    expect(h).not.toContain("10:45");
    expect(h).not.toContain("11:45");
    expect(h).toContain("12:00"); // empieza donde termina
  });

  it("el turno ocupado de un profesional no afecta a otro", () => {
    const r = base({
      profesionales: [prof("ana"), prof("beto")],
      turnosOcupados: [ocupado("11:00", "12:00")],
    });
    const slot = calcularDisponibilidad(r).find(
      (s) => s.inicio.getTime() === ba("2026-03-02", "11:00").getTime(),
    );
    expect(slot?.profesionalIds).toEqual(["beto"]);
  });
});

describe("profesionales calificados (S7) y 'cualquiera' (S4)", () => {
  it("solo ofrece a quienes realizan el servicio", () => {
    const r = base({ profesionales: [prof("ana"), prof("beto", { servicioIds: ["tintura"] })] });
    expect(calcularDisponibilidad(r)[0]?.profesionalIds).toEqual(["ana"]);
  });

  it("un profesional pedido que no hace el servicio no tiene slots", () => {
    const r = base({ profesionales: [prof("beto", { servicioIds: ["tintura"] })] });
    r.consulta = { ...r.consulta, profesionalId: "beto" };
    expect(calcularDisponibilidad(r)).toEqual([]);
  });

  it("un profesional específico solo lista a ese profesional", () => {
    const r = base({ profesionales: [prof("ana"), prof("beto")] });
    r.consulta = { ...r.consulta, profesionalId: "beto" };
    expect(calcularDisponibilidad(r)[0]?.profesionalIds).toEqual(["beto"]);
  });

  it("'cualquiera' une profesionales en un slot por horario, con unión de horarios distintos", () => {
    const r = base({
      profesionales: [prof("beto"), prof("ana", { franjas: franjasDe("10:00", "10:30") })],
    });
    const slots = calcularDisponibilidad(r);
    expect(slots[0]?.profesionalIds).toEqual(["ana", "beto"]);
    expect(slots[1]?.profesionalIds).toEqual(["beto"]);
    expect(new Set(slots.map((s) => s.inicio.getTime())).size).toBe(slots.length);
  });
});

describe("zona horaria con DST", () => {
  const tz = "America/Santiago";
  const cfg = (desde: string, hasta: string, fecha: string) =>
    base({
      negocio: {
        zonaHoraria: tz,
        franjas: franjasDe(desde, hasta, [0, 1, 2, 3, 4, 5, 6]),
        anticipacionMinMin: 0,
      },
      consulta: {
        servicioId: "corte",
        profesionalId: "cualquiera",
        desde: fecha,
        hasta: fecha,
        ahora: new Date(Date.parse(`${fecha}T00:00:00Z`) - 2 * 86_400_000),
      },
    });

  it("día normal de verano (UTC-3) y de invierno (UTC-4) mapea a instantes distintos", () => {
    expect(
      calcularDisponibilidad(cfg("10:00", "10:30", "2026-01-15"))[0]?.inicio.toISOString(),
    ).toBe("2026-01-15T13:00:00.000Z");
    expect(
      calcularDisponibilidad(cfg("10:00", "10:30", "2026-07-15"))[0]?.inicio.toISOString(),
    ).toBe("2026-07-15T14:00:00.000Z");
  });

  it("día con fin de DST (2026-04-04, 23:00 local se repite): sin duplicados, usa la primera ocurrencia", () => {
    const slots = calcularDisponibilidad(cfg("22:00", "24:00", "2026-04-04"));
    const ms = slots.map((s) => s.inicio.getTime());
    expect(new Set(ms).size).toBe(ms.length);
    expect(slots).toHaveLength(8); // 22:00 .. 23:45, la franja dura 3 h reales
    expect(slots[0]?.inicio.toISOString()).toBe("2026-04-05T01:00:00.000Z");
    expect(slots[4]?.inicio.toISOString()).toBe("2026-04-05T02:00:00.000Z"); // 23:00 UTC-3
  });

  it("día con inicio de DST (2026-09-06, se adelanta 1 h): no ofrece la hora inexistente", () => {
    // 00:00 -> 01:00 en Santiago: 00:00-00:59 no existe.
    const slots = calcularDisponibilidad(cfg("23:00", "24:00", "2026-09-05"));
    expect(slots).toHaveLength(3);
    const sig = calcularDisponibilidad(cfg("00:00", "02:00", "2026-09-06"));
    expect(sig[0]?.inicio.toISOString()).toBe("2026-09-06T04:00:00.000Z"); // 01:00 local, UTC-3
    expect(horas(sig, tz)[0]).toBe("01:00");
  });

  it("Europe/Madrid: 2026-03-29 (salto 02:00→03:00) no ofrece 02:00-02:59 y los instantes son correctos", () => {
    const r = base({
      negocio: {
        zonaHoraria: "Europe/Madrid",
        franjas: franjasDe("01:00", "04:00", [0, 1, 2, 3, 4, 5, 6]),
        anticipacionMinMin: 0,
      },
      consulta: {
        servicioId: "corte",
        profesionalId: "cualquiera",
        desde: "2026-03-29",
        hasta: "2026-03-29",
        ahora: new Date("2026-03-01T00:00:00Z"),
      },
    });
    const h = horas(calcularDisponibilidad(r), "Europe/Madrid");
    expect(h).toContain("01:30");
    expect(h).not.toContain("02:00");
    expect(h).not.toContain("02:45");
    expect(h).toContain("03:00");
  });
});

describe("entrada inválida", () => {
  it("duración negativa", () => {
    expect(() =>
      calcularDisponibilidad(base({ servicios: [{ id: "corte", duracionMin: -5 }] })),
    ).toThrow(/duracionMin.*entero positivo/);
  });
  it("margen negativo", () => {
    expect(() =>
      calcularDisponibilidad(base({ servicios: [{ ...corte, margenMin: -1 }] })),
    ).toThrow(/margenMin/);
  });
  it("fin antes del inicio en rango de fechas", () => {
    const r = base();
    r.consulta = { ...r.consulta, desde: "2026-03-05", hasta: "2026-03-02" };
    expect(() => calcularDisponibilidad(r)).toThrow(/hasta.*anterior.*desde/);
  });
  it("fin antes del inicio en un bloqueo", () => {
    const r = base({
      bloqueos: [{ inicio: ba("2026-03-02", "12:00"), fin: ba("2026-03-02", "11:00") }],
    });
    expect(() => calcularDisponibilidad(r)).toThrow(/bloqueo.*fin/);
  });
  it("fin antes del inicio en un turno ocupado", () => {
    const r = base({
      turnosOcupados: [
        { profesionalId: "ana", inicio: ba("2026-03-02", "12:00"), fin: ba("2026-03-02", "11:00") },
      ],
    });
    expect(() => calcularDisponibilidad(r)).toThrow(/turno ocupado.*fin/);
  });
  it("franja con desde >= hasta", () => {
    const r = base({ negocio: { franjas: franjasDe("12:00", "11:00") } });
    expect(() => calcularDisponibilidad(r)).toThrow(/franja.*desde.*anterior/);
  });
  it("zona horaria desconocida", () => {
    const r = base({
      negocio: { zonaHoraria: "Mars/Olympus", franjas: franjasDe("10:00", "20:00") },
    });
    expect(() => calcularDisponibilidad(r)).toThrow(/zona horaria.*Mars\/Olympus/);
  });
  it("servicio desconocido", () => {
    const r = base();
    r.consulta = { ...r.consulta, servicioId: "nope" };
    expect(() => calcularDisponibilidad(r)).toThrow(/servicio.*nope/);
  });
  it("profesional desconocido", () => {
    const r = base();
    r.consulta = { ...r.consulta, profesionalId: "nadie" };
    expect(() => calcularDisponibilidad(r)).toThrow(/profesional.*nadie/);
  });
  it("fecha mal formada y ahora inválido", () => {
    const r = base();
    r.consulta = { ...r.consulta, desde: "2026-02-30" };
    expect(() => calcularDisponibilidad(r)).toThrow(/fecha/);
    const r2 = base();
    r2.consulta = { ...r2.consulta, ahora: new Date("x") };
    expect(() => calcularDisponibilidad(r2)).toThrow(/ahora/);
  });
  it("grilla inválida", () => {
    const r = base({ negocio: { franjas: franjasDe("10:00", "20:00"), grillaMin: 0 } });
    expect(() => calcularDisponibilidad(r)).toThrow(/grillaMin/);
  });
});
