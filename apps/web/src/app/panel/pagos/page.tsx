import Link from "next/link";
import { redirect } from "next/navigation";
import { getAppDb } from "@/server/db";
import { cargarPanel } from "@/server/negocios/panel";
import { estadoConexionMp, leerCuenta, listarPagos } from "@/server/pagos/cuenta";
import {
  etiquetaEstadoPago,
  etiquetaLinkPago,
  mascararMpUserId,
  mensajeMp,
  textoConexionStaff,
} from "@/server/pagos/mensajes";
import { proveedorPagos } from "@/server/pagos/proveedor";
import { conectarMpAction, desconectarMpAction } from "./actions";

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

export default async function PagosPage({
  searchParams,
}: {
  searchParams: Promise<{ mp?: string }>;
}) {
  const aviso = mensajeMp((await searchParams).mp);
  const { usuario, activo } = await cargarPanel();
  if (!activo) redirect("/panel");
  const ctx = { usuarioId: usuario.id, negocioId: activo.id };
  const esOwner = activo.rol === "owner";
  const { modo } = proveedorPagos();
  const db = getAppDb();
  const cuenta = esOwner ? await leerCuenta(db, ctx) : null;
  const pagos = await listarPagos(db, ctx);
  const estadoStaff = esOwner ? null : await estadoConexionMp(db, ctx);

  return (
    <main>
      <p>
        <Link href="/panel">← Panel</Link>
      </p>
      <h1>Pagos · {activo.nombre}</h1>
      {modo === "falso" ? (
        <p role="status">
          <strong>Modo de prueba: Mercado Pago simulado.</strong> No se conecta ninguna cuenta real
          ni se cobra nada.
        </p>
      ) : null}
      {aviso ? <p role={aviso.tipo === "error" ? "alert" : "status"}>{aviso.texto}</p> : null}

      <h2>Mercado Pago</h2>
      {esOwner ? (
        cuenta ? (
          <>
            <ul>
              <li>Cuenta: {mascararMpUserId(cuenta.mpUserId)}</li>
              <li>Conectada el {fecha.format(cuenta.conectadoAt)}</li>
              <li>El acceso vence el {fecha.format(cuenta.expiraAt)}</li>
            </ul>
            <form action={conectarMpAction}>
              <button type="submit">Reconectar Mercado Pago</button>
            </form>
            <form action={desconectarMpAction}>
              <button type="submit">Desconectar</button>
            </form>
          </>
        ) : (
          <>
            <p>Mercado Pago no está conectado.</p>
            <form action={conectarMpAction}>
              <button type="submit">Conectar Mercado Pago</button>
            </form>
          </>
        )
      ) : (
        <>
          <p>{estadoStaff ? textoConexionStaff(estadoStaff, (d) => fecha.format(d)) : null}</p>
          <p>Solo el dueño puede conectar o desconectar Mercado Pago.</p>
        </>
      )}

      <h2>Últimos pagos de seña</h2>
      {pagos.length === 0 ? (
        <p>Todavía no hay pagos.</p>
      ) : (
        <table>
          <thead>
            <tr>
              <th>Turno</th>
              <th>Seña</th>
              <th>Estado</th>
              <th>Link de pago</th>
            </tr>
          </thead>
          <tbody>
            {pagos.map((p) => {
              const etiquetaLink = etiquetaLinkPago({
                estado: p.estado,
                link: p.linkPago,
                linkError: p.linkError,
              });
              return (
                <tr key={p.id}>
                  <td>{fecha.format(p.turnoInicio)}</td>
                  <td>{pesos.format(p.monto)}</td>
                  <td>{etiquetaEstadoPago(p.estado)}</td>
                  <td>
                    {p.estado === "pendiente" && p.linkPago ? (
                      <a href={p.linkPago} target="_blank" rel="noopener noreferrer">
                        {etiquetaLink}
                      </a>
                    ) : (
                      etiquetaLink
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
    </main>
  );
}
