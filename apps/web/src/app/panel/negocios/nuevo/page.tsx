import Link from "next/link";
import { mensajeErrorNegocio } from "@/server/negocios/activo";
import { requireUsuarioVerificado } from "@/server/negocios/panel";
import { NegocioForm } from "../../negocio-form";

export default async function NuevoNegocioPage({
  searchParams,
}: {
  searchParams: Promise<{ error?: string }>;
}) {
  await requireUsuarioVerificado();
  const error = mensajeErrorNegocio((await searchParams).error);

  return (
    <main>
      <h1>Nuevo negocio</h1>
      <p>Cada negocio es independiente: tiene sus propios turnos, clientes y configuración.</p>
      {error ? <p role="alert">{error}</p> : null}
      <NegocioForm volverA="nuevo" boton="Crear negocio" />
      <p>
        <Link href="/panel">Volver al panel</Link>
      </p>
    </main>
  );
}
