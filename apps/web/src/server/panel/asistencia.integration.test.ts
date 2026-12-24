import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type AgendaPrueba,
  sembrarAgenda,
  sembrarCliente,
  sembrarTurno,
} from "../../test-support/agenda";
import { type BasePrueba, crearBasePrueba } from "../../test-support/base-datos";
import { listarPendientesAsistencia, marcarAsistenciaPanel, mensajeAsistencia } from "./asistencia";

let base: BasePrueba;
let agenda: AgendaPrueba;
let agenda2: AgendaPrueba;
const AHORA = new Date("2026-03-10T15:00:00Z");
const hace = (h: number) => new Date(AHORA.getTime() - h * 3600_000);
const desdeAhora = (h: number) => new Date(AHORA.getTime() + h * 3600_000);

beforeAll(async () => {
  base = await crearBasePrueba();
  agenda = await sembrarAgenda(base, base.negocio);
  agenda2 = await sembrarAgenda(base, base.negocio2);
}, 60_000);
afterAll(async () => {
  await base?.cerrar();
});

const ctx = (usuarioId: string, negocioId: string) => ({ usuarioId, negocioId });
const estado = async (id: string) =>
  String((await base.admin.query("select estado from turno where id = $1", [id])).rows[0].estado);

describe("¿Vino? (S9): lista de pendientes", () => {
  it("muestra los reservado pasados de los últimos 7 días, sin futuros, marcados, cancelados ni ajenos", async () => {
    const cli = await sembrarCliente(base, base.negocio, "<b>Ana</b>");
    const pasado = await sembrarTurno(base, agenda, {
      inicio: hace(5),
      clienteId: cli,
      clienteNombre: "<script>x</script>",
    });
    const viejo = await sembrarTurno(base, agenda, { inicio: hace(24 * 6) });
    await sembrarTurno(base, agenda, { inicio: hace(24 * 8) }); // más de 7 días
    await sembrarTurno(base, agenda, { inicio: desdeAhora(3) });
    await sembrarTurno(base, agenda, { inicio: hace(6), estado: "completado" });
    await sembrarTurno(base, agenda, { inicio: hace(7), estado: "ausente" });
    await sembrarTurno(base, agenda, { inicio: hace(8), estado: "cancelado" });
    await sembrarTurno(base, agenda2, { inicio: hace(4) }); // de otro negocio
    for (const u of [base.owner, base.staff]) {
      const l = await listarPendientesAsistencia(base.db, ctx(u, base.negocio), AHORA);
      expect(l.map((t) => t.id)).toEqual([pasado, viejo]);
      // El texto va como dato, sin transformar (React lo escapa al renderizar).
      expect(l[0]).toMatchObject({
        clienteNombre: "<script>x</script>",
        servicioNombre: "Corte",
        profesionalNombre: "Ana",
      });
    }
  });

  it("un usuario sin membresía en el negocio no ve nada", async () => {
    expect(await listarPendientesAsistencia(base.db, ctx(base.otro, base.negocio), AHORA)).toEqual(
      [],
    );
  });
});

describe("¿Vino? (S9): marcar", () => {
  it("owner y staff marcan Vino (completado) y No vino (ausente)", async () => {
    const a = await sembrarTurno(base, agenda, { inicio: hace(30) });
    const b = await sembrarTurno(base, agenda, { inicio: hace(31) });
    expect(
      await marcarAsistenciaPanel(base.db, ctx(base.owner, base.negocio), {
        turnoId: a,
        estado: "completado",
        ahora: AHORA,
      }),
    ).toEqual({ ok: true, cambio: true });
    expect(
      await marcarAsistenciaPanel(base.db, ctx(base.staff, base.negocio), {
        turnoId: b,
        estado: "ausente",
        ahora: AHORA,
      }),
    ).toEqual({ ok: true, cambio: true });
    expect(await estado(a)).toBe("completado");
    expect(await estado(b)).toBe("ausente");
  });

  it("un turno de OTRO negocio se ve inexistente y no cambia", async () => {
    const ajeno = await sembrarTurno(base, agenda2, { inicio: hace(10) });
    const r = await marcarAsistenciaPanel(base.db, ctx(base.owner, base.negocio), {
      turnoId: ajeno,
      estado: "ausente",
      ahora: AHORA,
    });
    expect(r).toEqual({ ok: false, codigo: "turno_no_encontrado" });
    expect(await estado(ajeno)).toBe("reservado");
    // Y quien no es miembro del negocio no marca ni siquiera los propios de ese negocio.
    const propio = await sembrarTurno(base, agenda, { inicio: hace(11) });
    expect(
      await marcarAsistenciaPanel(base.db, ctx(base.otro, base.negocio), {
        turnoId: propio,
        estado: "completado",
        ahora: AHORA,
      }),
    ).toEqual({ ok: false, codigo: "turno_no_encontrado" });
    expect(await estado(propio)).toBe("reservado");
  });

  it("un turno futuro no se puede marcar (turno_futuro) y sigue reservado", async () => {
    const futuro = await sembrarTurno(base, agenda, { inicio: desdeAhora(2) });
    const r = await marcarAsistenciaPanel(base.db, ctx(base.owner, base.negocio), {
      turnoId: futuro,
      estado: "completado",
      ahora: AHORA,
    });
    expect(r).toEqual({ ok: false, codigo: "turno_futuro" });
    expect(await estado(futuro)).toBe("reservado");
  });

  it("cancelado, pendiente de seña o ya marcado al revés: turno_no_marcable; repetir la misma marca es idempotente", async () => {
    const canc = await sembrarTurno(base, agenda, { inicio: hace(12), estado: "cancelado" });
    const pend = await sembrarTurno(base, agenda, { inicio: hace(13), estado: "pendiente_sena" });
    const hecho = await sembrarTurno(base, agenda, { inicio: hace(14), estado: "completado" });
    const c = ctx(base.owner, base.negocio);
    for (const id of [canc, pend]) {
      expect(
        await marcarAsistenciaPanel(base.db, c, {
          turnoId: id,
          estado: "completado",
          ahora: AHORA,
        }),
      ).toEqual({ ok: false, codigo: "turno_no_marcable" });
    }
    expect(
      await marcarAsistenciaPanel(base.db, c, { turnoId: hecho, estado: "ausente", ahora: AHORA }),
    ).toEqual({ ok: false, codigo: "turno_no_marcable" });
    expect(
      await marcarAsistenciaPanel(base.db, c, {
        turnoId: hecho,
        estado: "completado",
        ahora: AHORA,
      }),
    ).toEqual({ ok: true, cambio: false });
    expect(await estado(canc)).toBe("cancelado");
    expect(await estado(pend)).toBe("pendiente_sena");
    expect(await estado(hecho)).toBe("completado");
  });

  it("ids y estados inválidos se rechazan sin tocar la base", async () => {
    const c = ctx(base.owner, base.negocio);
    expect(
      await marcarAsistenciaPanel(base.db, c, {
        turnoId: "no-uuid",
        estado: "completado",
        ahora: AHORA,
      }),
    ).toEqual({ ok: false, codigo: "id_invalido" });
    const t = await sembrarTurno(base, agenda, { inicio: hace(15) });
    expect(
      await marcarAsistenciaPanel(base.db, c, {
        turnoId: t,
        estado: "cancelado" as never,
        ahora: AHORA,
      }),
    ).toEqual({ ok: false, codigo: "estado_invalido" });
    expect(await estado(t)).toBe("reservado");
  });

  it("los mensajes están en español y los códigos desconocidos caen a uno genérico", () => {
    expect(mensajeAsistencia("turno_futuro").texto).toMatch(/todavía no empezó/i);
    expect(mensajeAsistencia("turno_no_marcable").texto).toMatch(/ya no se puede marcar/i);
    expect(mensajeAsistencia("marcado_vino").texto).toMatch(/vino/i);
    expect(mensajeAsistencia("zzz").texto).toMatch(/probá de nuevo/i);
  });
});
