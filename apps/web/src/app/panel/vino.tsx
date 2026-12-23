import type { TurnoPendiente } from "@/server/panel/asistencia";
import { marcarAsistenciaAction } from "./asistencia/actions";

const fecha = new Intl.DateTimeFormat("es-AR", {
  dateStyle: "medium",
  timeStyle: "short",
  timeZone: "America/Argentina/Buenos_Aires",
});

/** "¿Vino?" (S9): turnos pasados sin marcar. Todo el texto de clientes va como texto de React (se escapa). */
export function Vino({
  turnos,
  aviso,
}: {
  turnos: TurnoPendiente[];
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
                {fecha.format(t.inicio)} · {t.clienteNombre} · {t.servicioNombre} con{" "}
                {t.profesionalNombre}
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
