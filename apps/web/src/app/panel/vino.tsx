import type { TurnoPendiente } from "@/server/panel/asistencia";
import { formatearFechaHora } from "@/server/panel/formato";
import { marcarAsistenciaAction } from "./asistencia/actions";

/** "¿Vino?" (S9): turnos pasados sin marcar. Todo el texto de clientes va como texto de React (se escapa). */
export function Vino({
  turnos,
  zonaHoraria,
  aviso,
}: {
  turnos: TurnoPendiente[];
  /** Zona horaria del negocio: las horas se muestran en su hora local. */
  zonaHoraria: string;
  aviso: { tipo: "ok" | "error"; texto: string } | null;
}) {
  return (
    <section id="vino" aria-labelledby="vino-titulo">
      <h2 id="vino-titulo">¿Vino?</h2>
      <p>
        Marcá si cada cliente vino. Si no marcás un turno, a las 48 h de su fin se da por completado
        (cuenta como que vino).
      </p>
      {aviso ? <p role={aviso.tipo === "error" ? "alert" : "status"}>{aviso.texto}</p> : null}
      {turnos.length === 0 ? (
        <p>No hay turnos pasados sin marcar de los últimos 7 días.</p>
      ) : (
        <ul>
          {turnos.map((t) => (
            <li key={t.id}>
              <span>
                {formatearFechaHora(t.inicio, zonaHoraria)} · {t.clienteNombre} · {t.servicioNombre}{" "}
                con {t.profesionalNombre}
              </span>
              <form action={marcarAsistenciaAction}>
                <input type="hidden" name="turnoId" value={t.id} />
                <button type="submit" name="marca" value="vino">
                  Vino
                </button>{" "}
                <button type="submit" name="marca" value="no_vino">
                  No vino
                </button>
              </form>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
