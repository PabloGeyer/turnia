import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import {
  avisoClienteDeUrl,
  CONFIRMACION_BORRADO,
  contarTurnosFuturosActivos,
  leerClientePanel,
  listarTurnosDeCliente,
} from "@/server/clientes/panel";
import { getAppDb } from "@/server/db";
import { cargarPanel } from "@/server/negocios/panel";
import { borrarClienteAction } from "../../actions";

export const dynamic = "force-dynamic";

/** Paso de confirmación del borrado: dice qué se borra, qué se conserva y pide escribir BORRAR. */
export default async function BorrarClientePage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ e?: string }>;
}) {
  const { id } = await params;
  const error = avisoClienteDeUrl((await searchParams).e);
  const { usuario, activo } = await cargarPanel();
  if (!activo) redirect("/panel");
  if (activo.rol !== "owner") redirect("/panel/clientes?e=solo_owner");
  const ctx = { usuarioId: usuario.id, negocioId: activo.id };
  const db = getAppDb();
  const cliente = await leerClientePanel(db, ctx, id);
  if (!cliente) notFound();
  if (cliente.borradoAt !== null) redirect(`/panel/clientes/${id}`);
  const futuros = contarTurnosFuturosActivos(await listarTurnosDeCliente(db, ctx, id), new Date());

  return (
    <main>
      <p>
        <Link href={`/panel/clientes/${id}`}>← Volver al cliente</Link>
      </p>
      <h1>Borrar los datos de {cliente.nombre ?? cliente.telefono}</h1>
      {error ? <p role="alert">{error.texto}</p> : null}
      <p>
        <strong>Esto no se puede deshacer.</strong> Se hace a pedido del cliente (Ley 25.326).
      </p>
      <h2>Se borra</h2>
      <ul>
        <li>Su nombre y su teléfono.</li>
        <li>El texto de todos los mensajes de su conversación.</li>
        <li>Su nombre y teléfono en todos sus turnos (pasan a "Cliente eliminado").</li>
      </ul>
      <h2>Se conserva</h2>
      <ul>
        <li>
          Los turnos (fecha, servicio, profesional, precio, seña y estado), para la agenda y la
          contabilidad.
        </li>
        <li>Los pagos de seña (importes e identificadores, sin datos personales).</li>
        <li>Qué mensajes hubo y cuándo, sin su texto.</li>
      </ul>
      {futuros > 0 ? (
        <p role="alert">
          <strong>
            Atención: este cliente tiene {futuros}{" "}
            {futuros === 1 ? "turno futuro activo" : "turnos futuros activos"}.
          </strong>{" "}
          No se cancelan al borrar: van a seguir en la agenda a nombre de "Cliente eliminado".
        </p>
      ) : null}
      <p>
        Turnia no puede borrar copias que hayas guardado fuera (audios, capturas, anotaciones):
        borralas vos.
      </p>
      <form action={borrarClienteAction}>
        <input type="hidden" name="clienteId" value={cliente.id} />
        <label>
          Para confirmar, escribí {CONFIRMACION_BORRADO}
          <input name="confirmacion" required autoComplete="off" />
        </label>
        <button type="submit">Borrar datos del cliente</button>
      </form>
    </main>
  );
}
