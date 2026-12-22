import Link from "next/link";
import { redirect } from "next/navigation";
import { getAppDb } from "@/server/db";
import { cargarPanel } from "@/server/negocios/panel";
import { estadoConexionWa, leerWaCuenta } from "@/server/whatsapp/cuenta";
import { mensajeWa, textoConexionWaStaff } from "@/server/whatsapp/mensajes";
import { proveedorWhatsApp } from "@/server/whatsapp/runtime";
import { desconectarWhatsAppAction, iniciarSignupAction } from "./actions";
import { ConectarWhatsApp } from "./conectar";

export const dynamic = "force-dynamic";

const fecha = new Intl.DateTimeFormat("es-AR", {
  dateStyle: "medium",
  timeStyle: "short",
  timeZone: "America/Argentina/Buenos_Aires",
});

export default async function WhatsAppPage({
  searchParams,
}: {
  searchParams: Promise<{ wa?: string }>;
}) {
  const aviso = mensajeWa((await searchParams).wa);
  const { usuario, activo } = await cargarPanel();
  if (!activo) redirect("/panel");
  const ctx = { usuarioId: usuario.id, negocioId: activo.id };
  const esOwner = activo.rol === "owner";
  const { modo } = proveedorWhatsApp();
  const db = getAppDb();
  // El dueño lee la cuenta (sin token); el staff solo el estado: la base no le deja ver la fila.
  const cuenta = esOwner ? await leerWaCuenta(db, ctx) : null;
  const estadoStaff = esOwner ? null : await estadoConexionWa(db, ctx);

  return (
    <main>
      <p>
        <Link href="/panel">← Panel</Link>
      </p>
      <h1>WhatsApp · {activo.nombre}</h1>
      {modo === "falso" ? (
        <p role="status">
          <strong>Modo de prueba: WhatsApp simulado.</strong> No se conecta ningún número real ni se
          envía ni se recibe nada de WhatsApp.
        </p>
      ) : null}
      {aviso ? <p role={aviso.tipo === "error" ? "alert" : "status"}>{aviso.texto}</p> : null}

      <h2>Número del negocio</h2>
      {esOwner ? (
        cuenta ? (
          <>
            <ul>
              <li>Número: {cuenta.displayPhone}</li>
              <li>Conectado el {fecha.format(cuenta.conectadoAt)}</li>
            </ul>
            <ConectarWhatsApp iniciar={iniciarSignupAction} etiqueta="Reconectar WhatsApp" />
            <form action={desconectarWhatsAppAction}>
              <button type="submit">Desconectar</button>
            </form>
          </>
        ) : (
          <>
            <p>WhatsApp no está conectado: el bot todavía no puede atender a tus clientes.</p>
            <ConectarWhatsApp iniciar={iniciarSignupAction} etiqueta="Conectar WhatsApp" />
          </>
        )
      ) : (
        <>
          <p>{estadoStaff ? textoConexionWaStaff(estadoStaff, (d) => fecha.format(d)) : null}</p>
          <p>Solo el dueño puede conectar o desconectar WhatsApp.</p>
        </>
      )}
    </main>
  );
}
