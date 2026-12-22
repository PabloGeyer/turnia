import Link from "next/link";
import { mensajeErrorNegocio } from "@/server/negocios/activo";
import { cargarPanel } from "@/server/negocios/panel";
import { seleccionarNegocioAction } from "./actions";
import { NegocioForm } from "./negocio-form";

export default async function PanelPage({
  searchParams,
}: {
  searchParams: Promise<{ error?: string }>;
}) {
  const error = mensajeErrorNegocio((await searchParams).error);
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
        <Link href="/panel/clientes">Clientes</Link>
      </header>
      <h1>{activo.nombre}</h1>
      <p>
        {activo.rubro} · {activo.rol === "owner" ? "Dueño" : "Equipo"}
      </p>
    </main>
  );
}
