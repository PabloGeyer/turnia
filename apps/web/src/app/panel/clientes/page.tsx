import Link from "next/link";
import { redirect } from "next/navigation";
import { avisoClienteDeUrl, listarClientesPanel, resumenBorrado } from "@/server/clientes/panel";
import { getAppDb } from "@/server/db";
import { cargarPanel } from "@/server/negocios/panel";

export const dynamic = "force-dynamic";

const fecha = new Intl.DateTimeFormat("es-AR", {
  dateStyle: "short",
  timeStyle: "short",
  timeZone: "America/Argentina/Buenos_Aires",
});

const entero = (v: string | undefined) => {
  const n = Number(v);
  return Number.isInteger(n) && n >= 0 && n <= 100000 ? n : 0;
};

export default async function ClientesPage({
  searchParams,
}: {
  searchParams: Promise<{
    q?: string;
    e?: string;
    borrado?: string;
    t?: string;
    f?: string;
    m?: string;
    ya?: string;
  }>;
}) {
  const sp = await searchParams;
  const error = avisoClienteDeUrl(sp.e);
  const { usuario, activo } = await cargarPanel();
  if (!activo) redirect("/panel");
  const q = (sp.q ?? "").slice(0, 100);
  const clientes = await listarClientesPanel(
    getAppDb(),
    { usuarioId: usuario.id, negocioId: activo.id },
    q || undefined,
  );
  const resumen =
    sp.borrado === "1"
      ? resumenBorrado({
          clienteId: "",
          yaBorrado: sp.ya === "1",
          turnosAnonimizados: entero(sp.t),
          turnosFuturosActivos: entero(sp.f),
          mensajesBorrados: entero(sp.m),
        })
      : null;

  return (
    <main>
      <p>
        <Link href="/panel">← Panel</Link>
      </p>
      <h1>Clientes · {activo.nombre}</h1>
      {error ? <p role="alert">{error.texto}</p> : null}
      {resumen ? (
        <section role="status">
          <h2>Datos del cliente borrados</h2>
          <p>Se borró:</p>
          <ul>
            {resumen.borrado.map((t) => (
              <li key={t}>{t}</li>
            ))}
          </ul>
          {resumen.conservado.length > 0 ? (
            <>
              <p>Se conserva:</p>
              <ul>
                {resumen.conservado.map((t) => (
                  <li key={t}>{t}</li>
                ))}
              </ul>
            </>
          ) : null}
          {resumen.advertencias.map((t) => (
            <p key={t} role="alert">
              {t}
            </p>
          ))}
        </section>
      ) : null}
      <form method="get">
        <label>
          Buscar
          <input type="search" name="q" defaultValue={q} maxLength={100} />
        </label>
        <button type="submit">Buscar</button>
      </form>
      {clientes.length === 0 ? (
        <p>No hay clientes.</p>
      ) : (
        <ul>
          {clientes.map((c) => (
            <li key={c.id}>
              <Link href={`/panel/clientes/${c.id}`}>{c.nombre ?? c.telefono}</Link>
              {c.nombre ? ` · ${c.telefono}` : ""} · último contacto{" "}
              {fecha.format(c.ultimoContactoAt)}
            </li>
          ))}
        </ul>
      )}
    </main>
  );
}
