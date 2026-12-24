import Link from "next/link";
import { redirect } from "next/navigation";
import { getAppDb } from "@/server/db";
import { cargarPanel } from "@/server/negocios/panel";
import { cargarMetricas, etiquetaMes, mesesDisponibles } from "@/server/panel/metricas";

export const dynamic = "force-dynamic";

const pesos = new Intl.NumberFormat("es-AR", {
  style: "currency",
  currency: "ARS",
  maximumFractionDigits: 0,
});
const porcentaje = new Intl.NumberFormat("es-AR", { style: "percent", maximumFractionDigits: 1 });
const fecha = new Intl.DateTimeFormat("es-AR", { dateStyle: "medium", timeZone: "UTC" });

const ESTADOS: [string, string][] = [
  ["reservado", "Reservados"],
  ["completado", "Completados (vinieron)"],
  ["ausente", "Ausentes (no vinieron)"],
  ["cancelado", "Cancelados"],
  ["pendiente_sena", "Esperando la seña"],
];
const DIAS: Record<string, string> = {
  lun: "Lunes",
  mar: "Martes",
  mie: "Miércoles",
  jue: "Jueves",
  vie: "Viernes",
  sab: "Sábado",
  dom: "Domingo",
};

/** Barra simple y accesible: `<meter>` (el lector de pantalla anuncia el valor). */
function Barra({ valor, maximo, texto }: { valor: number; maximo: number; texto: string }) {
  return (
    <meter min={0} max={maximo} value={Math.min(valor, maximo)} aria-label={texto}>
      {texto}
    </meter>
  );
}

export default async function EstadisticasPage({
  searchParams,
}: {
  searchParams: Promise<{ mes?: string }>;
}) {
  const sp = await searchParams;
  const { usuario, activo } = await cargarPanel();
  if (!activo) redirect("/panel");
  const ahora = new Date();
  const m = await cargarMetricas(
    getAppDb(),
    { usuarioId: usuario.id, negocioId: activo.id },
    { mes: sp.mes, ahora },
  );
  const meses = mesesDisponibles(ahora, m.zonaHoraria);
  if (!meses.includes(m.mes)) meses.push(m.mes);
  const v = m.ingresos.variacion;
  const maxDia = Math.max(1, ...m.masPedidos.dias.map((d) => d.cantidad));
  const maxHora = Math.max(1, ...m.masPedidos.horarios.map((h) => h.cantidad));

  return (
    <main>
      <p>
        <Link href="/panel">← Panel</Link>
      </p>
      <h1>Estadísticas · {activo.nombre}</h1>
      <form method="get">
        <label>
          Mes{" "}
          <select name="mes" defaultValue={m.mes}>
            {meses.map((x) => (
              <option key={x} value={x}>
                {etiquetaMes(x)}
              </option>
            ))}
          </select>
        </label>{" "}
        <button type="submit">Ver</button>
      </form>
      <p>
        Mes elegido: <strong>{etiquetaMes(m.mes)}</strong> (horario de {m.zonaHoraria}).
      </p>

      <section aria-labelledby="ingresos">
        <h2 id="ingresos">Ingresos del mes</h2>
        <p>
          <strong>{pesos.format(m.ingresos.actual)}</strong>
        </p>
        {m.ingresos.anterior === 0 || v.porcentaje === null ? (
          <p>Sin datos del mes anterior ({etiquetaMes(m.mesAnterior)}).</p>
        ) : (
          <p>
            {v.absoluta >= 0 ? "+" : "−"}
            {pesos.format(Math.abs(v.absoluta))} ({v.porcentaje >= 0 ? "+" : "−"}
            {porcentaje.format(Math.abs(v.porcentaje) / 100)}) contra {etiquetaMes(m.mesAnterior)} (
            {pesos.format(m.ingresos.anterior)}).
          </p>
        )}
        {m.ingresos.senasRetenidas > 0 ? (
          <p>Incluye {pesos.format(m.ingresos.senasRetenidas)} de señas que el negocio se quedó.</p>
        ) : null}
      </section>

      <section aria-labelledby="turnos">
        <h2 id="turnos">Turnos y ocupación</h2>
        <p>Turnos del mes: {m.turnos.total}</p>
        <ul>
          {ESTADOS.map(([clave, etiqueta]) => (
            <li key={clave}>
              {etiqueta}: {m.turnos.porEstado[clave as keyof typeof m.turnos.porEstado]}
            </li>
          ))}
        </ul>
        {m.turnos.ocupacion === null ? (
          <p>Ocupación: sin horarios cargados para calcularla.</p>
        ) : (
          <p>
            Ocupación de la agenda: {porcentaje.format(m.turnos.ocupacion)}{" "}
            <Barra
              valor={m.turnos.ocupacion}
              maximo={1}
              texto={`Ocupación ${porcentaje.format(m.turnos.ocupacion)}`}
            />
          </p>
        )}
      </section>

      <section aria-labelledby="ausentismo">
        <h2 id="ausentismo">Ausentismo</h2>
        {m.ausentismo.tasa === null ? (
          <p>Todavía no hay turnos cerrados este mes.</p>
        ) : (
          <>
            <p>
              No vinieron {m.ausentismo.ausentes} de{" "}
              {m.ausentismo.ausentes + m.ausentismo.atendidos} turnos (
              {porcentaje.format(m.ausentismo.tasa)}){" "}
              <Barra
                valor={m.ausentismo.tasa}
                maximo={1}
                texto={`Ausentismo ${porcentaje.format(m.ausentismo.tasa)}`}
              />
            </p>
            <p>Plata perdida por ausencias: {pesos.format(m.ausentismo.plataPerdida)}</p>
          </>
        )}
      </section>

      <section aria-labelledby="pedidos">
        <h2 id="pedidos">Días y horarios más pedidos</h2>
        {m.masPedidos.dias.length === 0 ? (
          <p>Sin turnos este mes.</p>
        ) : (
          <>
            <h3>Días</h3>
            <ol>
              {m.masPedidos.dias.map((d) => (
                <li key={d.dia}>
                  {DIAS[d.dia] ?? d.dia}: {d.cantidad}{" "}
                  <Barra
                    valor={d.cantidad}
                    maximo={maxDia}
                    texto={`${DIAS[d.dia] ?? d.dia}: ${d.cantidad} turnos`}
                  />
                </li>
              ))}
            </ol>
            <h3>Horarios</h3>
            <ol>
              {m.masPedidos.horarios.map((h) => (
                <li key={h.hora}>
                  {h.hora}: {h.cantidad}{" "}
                  <Barra
                    valor={h.cantidad}
                    maximo={maxHora}
                    texto={`${h.hora}: ${h.cantidad} turnos`}
                  />
                </li>
              ))}
            </ol>
          </>
        )}
      </section>

      <section aria-labelledby="clientes">
        <h2 id="clientes">Clientes</h2>
        <p>
          Nuevos: {m.clientes.nuevos} · Recurrentes: {m.clientes.recurrentes}
        </p>
        <h3>Dejaron de venir</h3>
        <p>Clientes con 2 turnos o más que no vienen hace 60 días o más.</p>
        {m.dejaronDeVenir.length === 0 ? (
          <p>Ninguno por ahora.</p>
        ) : (
          <>
            <ul>
              {m.dejaronDeVenir.map((c) => (
                <li key={c.clienteId}>
                  <Link href={`/panel/clientes/${c.clienteId}`}>
                    {c.nombre ?? c.telefono ?? "Sin nombre"}
                  </Link>{" "}
                  · {c.turnos} turnos · último: {fecha.format(c.ultimoTurno)} (hace {c.diasSinVenir}{" "}
                  días)
                </li>
              ))}
            </ul>
            {m.totalDejaronDeVenir > m.dejaronDeVenir.length ? (
              <p>Mostramos los {m.dejaronDeVenir.length} que hace más que no vienen.</p>
            ) : null}
          </>
        )}
      </section>
    </main>
  );
}
