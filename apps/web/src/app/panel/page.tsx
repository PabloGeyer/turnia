import Link from "next/link";
import { getAppDb } from "@/server/db";
import { mensajeErrorNegocio } from "@/server/negocios/activo";
import { cargarPanel } from "@/server/negocios/panel";
import { listarPendientesAsistencia, mensajeAsistencia } from "@/server/panel/asistencia";
import { leerZonaNegocio } from "@/server/panel/formato";
import { seleccionarNegocioAction } from "./actions";
import { NegocioForm } from "./negocio-form";
import { Vino } from "./vino";

export const dynamic = "force-dynamic";

export default async function PanelPage({
  searchParams,
}: {
  searchParams: Promise<{ error?: string; a?: string }>;
}) {
  const sp = await searchParams;
  const error = mensajeErrorNegocio(sp.error);
  const { usuario, negocios, activo } = await cargarPanel();

  if (!activo) {
    return (
      <main>
        <h1>Panel</h1>
        <p>Hola, {usuario.nombre}.</p>
        <h2>Creá tu primer negocio</h2>
        {error ? <p role="alert">{error}</p> : null}
        <NegocioForm volverA="panel" boton="Crear negocio" />
      </main>
    );
  }

  return (
    <main>
      <header>
        <p>Hola, {usuario.nombre}.</p>
        {negocios.length > 1 ? (
          <form action={seleccionarNegocioAction}>
            <label>
              Negocio
              <select name="negocioId" defaultValue={activo.id}>
                {negocios.map((negocio) => (
                  <option key={negocio.id} value={negocio.id}>
                    {negocio.nombre}
                  </option>
                ))}
              </select>
            </label>
            <button type="submit">Cambiar</button>
          </form>
        ) : null}
        <Link href="/panel/negocios/nuevo">Crear otro negocio</Link>{" "}
        <Link href="/panel/asistente">Asistente</Link> <Link href="/panel/pagos">Pagos</Link>{" "}
        <Link href="/panel/whatsapp">WhatsApp</Link>{" "}
        <Link href="/panel/conversaciones">Conversaciones</Link>{" "}
        <Link href="/panel/clientes">Clientes</Link>{" "}
        <Link href="/panel/estadisticas">Estadísticas</Link>{" "}
        <Link href="/panel/alertas">Alertas</Link>
      </header>
      <h1>{activo.nombre}</h1>
      <p>
        {activo.rubro} · {activo.rol === "owner" ? "Dueño" : "Equipo"}
      </p>
      <Vino
        turnos={
          await listarPendientesAsistencia(
            getAppDb(),
            { usuarioId: usuario.id, negocioId: activo.id },
            new Date(),
          )
        }
        zonaHoraria={
          await leerZonaNegocio(getAppDb(), { usuarioId: usuario.id, negocioId: activo.id })
        }
        aviso={sp.a ? mensajeAsistencia(sp.a) : null}
      />
    </main>
  );
}
