// biome-ignore-all lint/style/noNonNullAssertion: los tests editan fixtures de tamaño conocido
import { describe, expect, it } from "vitest";
import { diffConfig } from "./diff.js";
import { configEjemplo } from "./fixtures.js";
import type { ConfigNegocio } from "./schema.js";

const textos = (a: ConfigNegocio, b: ConfigNegocio) => diffConfig(a, b).map((c) => c.texto);

describe("diffConfig", () => {
  it("sin cambios → lista vacía", () => {
    expect(diffConfig(configEjemplo(), configEjemplo())).toEqual([]);
  });

  it("agregar un servicio (alisado, 2 h, $35.000)", () => {
    const p = configEjemplo();
    p.servicios.push({
      clave: "alisado",
      nombre: "Alisado",
      duracionMin: 120,
      precio: 35000,
      margenMin: 0,
      sena: { tipo: "heredar" },
      activo: true,
    });
    const d = diffConfig(configEjemplo(), p);
    expect(d).toHaveLength(1);
    expect(d[0]).toMatchObject({
      tipo: "agregado",
      entidad: "servicio",
      clave: "alisado",
      grupo: "servicios",
    });
    expect(d[0]!.texto).toBe("Se agrega el servicio «Alisado»: 2 h, $35.000");
  });

  it("subir todo un 10%: un cambio por servicio con antes→después", () => {
    const p = configEjemplo();
    for (const s of p.servicios) s.precio = Math.round(s.precio * 1.1);
    const d = diffConfig(configEjemplo(), p);
    expect(d.map((c) => c.texto)).toEqual([
      "Servicio «Corte»: precio de $7.000 a $7.700",
      "Servicio «Barba»: precio de $4.000 a $4.400",
      "Servicio «Corte + barba»: precio de $10.000 a $11.000",
    ]);
    expect(d[0]).toEqual({
      grupo: "servicios",
      tipo: "modificado",
      entidad: "servicio",
      clave: "corte",
      campo: "precio",
      antes: 7000,
      despues: 7700,
      texto: "Servicio «Corte»: precio de $7.000 a $7.700",
    });
  });

  it("renombrar un servicio (identidad por clave)", () => {
    const p = configEjemplo();
    p.servicios[0]!.nombre = "Corte clásico";
    expect(diffConfig(configEjemplo(), p)).toEqual([
      expect.objectContaining({
        tipo: "modificado",
        entidad: "servicio",
        clave: "corte",
        campo: "nombre",
        antes: "Corte",
        despues: "Corte clásico",
        texto: "Servicio «Corte»: nombre de «Corte» a «Corte clásico»",
      }),
    ]);
  });

  it("eliminar un servicio", () => {
    const p = configEjemplo();
    p.servicios.splice(1, 1);
    p.profesionales[0]!.servicios = ["corte", "corte-barba"];
    const d = diffConfig(configEjemplo(), p);
    expect(d.map((c) => c.texto)).toEqual([
      "Se elimina el servicio «Barba»",
      "Profesional «Lucas»: servicios de Corte, Barba, Corte + barba a Corte, Corte + barba",
    ]);
    expect(d[0]).toMatchObject({ tipo: "eliminado", entidad: "servicio", clave: "barba" });
  });

  it("cambio de duración y margen se muestran en minutos / horas", () => {
    const p = configEjemplo();
    p.servicios[0]!.duracionMin = 45;
    p.servicios[0]!.margenMin = 10;
    expect(textos(configEjemplo(), p)).toEqual([
      "Servicio «Corte»: duración de 30 min a 45 min",
      "Servicio «Corte»: margen de 0 min a 10 min",
    ]);
  });

  it("cambio de horario del negocio", () => {
    const p = configEjemplo();
    p.horarios.sab = [{ desde: "10:00", hasta: "13:00" }];
    p.horarios.lun = [{ desde: "10:00", hasta: "20:00" }];
    delete p.horarios.mar;
    const d = diffConfig(configEjemplo(), p);
    expect(d.map((c) => c.texto)).toEqual([
      "Horario del negocio, lunes: de cerrado a 10:00–20:00",
      "Horario del negocio, martes: de 10:00–20:00 a cerrado",
      "Horario del negocio, sábado: de 10:00–20:00 a 10:00–13:00",
    ]);
    expect(d[2]).toMatchObject({
      grupo: "horarios",
      entidad: "horario",
      clave: "sab",
      campo: "franjas",
      antes: "10:00–20:00",
      despues: "10:00–13:00",
    });
  });

  it("cambio de seña", () => {
    const p = configEjemplo();
    p.sena = { tipo: "porcentaje", valor: 30, reembolsableHastaHoras: 48 };
    expect(textos(configEjemplo(), p)).toEqual([
      "Seña: de $3.000 fija a 30% del precio",
      "Seña, horas de reembolso: de 24 h a 48 h",
    ]);
  });

  it("anticipación, feriados y zona horaria", () => {
    const p = configEjemplo();
    p.anticipacion = { minMinutos: 120, maxDias: 60 };
    p.atiendeFeriados = true;
    expect(textos(configEjemplo(), p)).toEqual([
      "Anticipación mínima: de 1 h a 2 h",
      "Anticipación máxima: de 30 días a 60 días",
      "Feriados: ahora se atiende",
    ]);
  });

  it("profesionales: alta, baja, francos, horarios propios", () => {
    const p = configEjemplo();
    p.profesionales.splice(1, 1);
    p.profesionales.push({
      clave: "sofi",
      nombre: "Sofi",
      servicios: ["corte"],
      francos: [],
      activo: true,
    });
    p.profesionales[0]!.francos = ["lun"];
    p.profesionales[0]!.horarios = { mar: [{ desde: "12:00", hasta: "18:00" }] };
    const d = diffConfig(configEjemplo(), p);
    expect(d.map((c) => c.texto)).toEqual([
      "Se agrega el profesional «Sofi» (hace: Corte)",
      "Profesional «Lucas»: francos de ninguno a lunes",
      "Profesional «Lucas»: horarios propios de usa los del negocio a martes 12:00–18:00",
      "Se elimina el profesional «Mati»",
    ]);
    expect(d.every((c) => c.grupo === "profesionales")).toBe(true);
  });

  it("bloqueos: alta y baja", () => {
    const a = configEjemplo();
    a.bloqueos = [{ desde: "2026-12-31", hasta: "2026-12-31", motivo: "Fin de año" }];
    const p = configEjemplo();
    p.bloqueos = [{ desde: "2026-12-24", hasta: "2026-12-24", motivo: "Nochebuena" }];
    const d = diffConfig(a, p);
    expect(d.map((c) => c.texto)).toEqual([
      "Se agrega el bloqueo del 2026-12-24 (Nochebuena)",
      "Se elimina el bloqueo del 2026-12-31 (Fin de año)",
    ]);
    expect(d[0]).toMatchObject({ grupo: "bloqueos", tipo: "agregado", entidad: "bloqueo" });
  });

  it("orden estable: grupos fijos, y mismo resultado ante entrada igual", () => {
    const p = configEjemplo();
    p.bloqueos = [{ desde: "2026-12-24", hasta: "2026-12-24", motivo: "x" }];
    p.atiendeFeriados = true;
    p.sena = { tipo: "ninguna", reembolsableHastaHoras: 24 };
    p.servicios[0]!.precio = 1;
    p.profesionales[0]!.activo = false;
    p.horarios.dom = [{ desde: "10:00", hasta: "12:00" }];
    p.anticipacion.maxDias = 5;
    const d1 = diffConfig(configEjemplo(), p);
    expect(d1.map((c) => c.grupo)).toEqual([
      "servicios",
      "profesionales",
      "horarios",
      "sena",
      "anticipacion",
      "feriados",
      "bloqueos",
    ]);
    expect(diffConfig(configEjemplo(), p)).toEqual(d1);
  });
});
