import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { leerClientePanel, listarTurnosDeCliente } from "@/server/clientes/panel";
import { getAppDb } from "@/server/db";
import { cargarPanel } from "@/server/negocios/panel";

export const dynamic = "force-dynamic";

const fecha = new Intl.DateTimeFormat("es-AR", {
  dateStyle: "medium",
  timeStyle: "short",
  timeZone: "America/Argentina/Buenos_Aires",
});
const pesos = new Intl.NumberFormat("es-AR", {
  style: "currency",
  currency: "ARS",
  maximumFractionDigits: 0,
});
const ESTADOS: Record<string, string> = {
  pendiente_sena: "Pendiente de seña",
  reservado: "Reservado",
  cancelado: "Cancelado",
  completado: "Completado",
  ausente: "Ausente",
};

export default async function ClientePage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const { usuario, activo } = await cargarPanel();
  if (!activo) redirect("/panel");
  const ctx = { usuarioId: usuario.id, negocioId: activo.id };
  const db = getAppDb();
  const cliente = await leerClientePanel(db, ctx, id);
  if (!cliente) notFound();
  const borrado = cliente.borradoAt !== null;
  const turnos = await listarTurnosDeCliente(db, ctx, id);

  return (
    <main>
      <p>
        <Link href="/panel/clientes">← Clientes</Link>
      </p>
      <h1>{borrado ? "Cliente eliminado" : (cliente.nombre ?? cliente.telefono)}</h1>
      {borrado ? (
        <p>Los datos personales de este cliente se borraron a su pedido.</p>
      ) : (
        <p>{cliente.nombre ? cliente.telefono : null}</p>
      )}

      <h2>Turnos</h2>
      {turnos.length === 0 ? (
        <p>Este cliente no tiene turnos.</p>
      ) : (
        <table>
          <thead>
            <tr>
              <th>Fecha</th>
              <th>Servicio</th>
              <th>Profesional</th>
              <th>Precio</th>
              <th>Estado</th>
            </tr>
          </thead>
          <tbody>
            {turnos.map((t) => (
              <tr key={t.id}>
                <td>{fecha.format(t.inicio)}</td>
                <td>{t.servicio}</td>
                <td>{t.profesional}</td>
                <td>{pesos.format(t.precio)}</td>
                <td>{ESTADOS[t.estado] ?? "Estado desconocido"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      {!borrado ? (
        activo.rol === "owner" ? (
          <p>
            <Link href={`/panel/clientes/${cliente.id}/borrar`}>Borrar datos del cliente</Link>
          </p>
        ) : (
          <p>Solo el dueño puede borrar los datos de un cliente.</p>
        )
      ) : null}
    </main>
  );
}
