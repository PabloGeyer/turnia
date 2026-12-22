import { ventanaAbierta } from "@turnia/core";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import {
  avisoDeUrl,
  etiquetaMotivo,
  MENSAJE_CONTENIDO_MAX,
  obtenerConversacionPanel,
} from "@/server/conversaciones/bandeja";
import { getAppDb } from "@/server/db";
import { cargarPanel } from "@/server/negocios/panel";
import { devolverAction, responderAction, tomarAction } from "../actions";
import { BurbujaMensaje } from "../burbuja";

export const dynamic = "force-dynamic";

export default async function ConversacionPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ r?: string }>;
}) {
  const { id } = await params;
  const aviso = avisoDeUrl((await searchParams).r);
  const { usuario, activo } = await cargarPanel();
  if (!activo) redirect("/panel");
  const c = await obtenerConversacionPanel(
    getAppDb(),
    { usuarioId: usuario.id, negocioId: activo.id },
    id,
  );
  if (!c) notFound();

  const humano = c.estado === "humano";
  const laTengoYo = humano && c.tomadaPor === usuario.id;
  const laTieneOtro = humano && c.tomadaPor !== null && c.tomadaPor !== usuario.id;
  const ventana = ventanaAbierta({
    ultimoMensajeClienteEn: c.ultimoMensajeClienteAt,
    ahora: new Date(),
  });

  return (
    <main>
      <p>
        <Link href="/panel/conversaciones">← Conversaciones</Link>
      </p>
      <h1>{c.clienteNombre ?? c.clienteTelefono}</h1>
      <p>{c.clienteNombre ? c.clienteTelefono : null}</p>
      {aviso ? <p role={aviso.tipo === "error" ? "alert" : "status"}>{aviso.texto}</p> : null}

      {humano ? (
        <p role="note">
          <strong>El bot está en pausa en esta conversación.</strong>{" "}
          {etiquetaMotivo(c.derivadaMotivo)}.
          {laTengoYo
            ? " La tenés vos."
            : laTieneOtro
              ? " La tiene otra persona."
              : " Nadie la tomó todavía."}
        </p>
      ) : (
        <p role="note">Esta conversación la atiende el bot.</p>
      )}

      <h2>Mensajes</h2>
      {c.mensajes.length === 0 ? (
        <p>Todavía no hay mensajes.</p>
      ) : (
        <ul style={{ listStyle: "none", padding: 0 }}>
          {c.mensajes.map((m) => (
            <BurbujaMensaje key={m.id} mensaje={m} />
          ))}
        </ul>
      )}

      {!humano || (humano && c.tomadaPor === null) ? (
        <form action={tomarAction}>
          <input type="hidden" name="conversacionId" value={c.id} />
          <button type="submit">Tomar conversación</button>
        </form>
      ) : null}

      {humano ? (
        <>
          <h2>Contestar</h2>
          {ventana ? (
            <form action={responderAction}>
              <input type="hidden" name="conversacionId" value={c.id} />
              <label>
                Mensaje
                <textarea name="contenido" required maxLength={MENSAJE_CONTENIDO_MAX} rows={4} />
              </label>
              <button type="submit">Enviar por WhatsApp</button>
            </form>
          ) : (
            <p role="alert">
              Pasaron más de 24 horas desde el último mensaje del cliente: WhatsApp no permite
              mandar texto libre. Para retomar la conversación hace falta una plantilla aprobada, y
              todavía no se puede enviar desde el panel. Si el cliente escribe de nuevo, vas a poder
              contestar.
            </p>
          )}
          <form action={devolverAction}>
            <input type="hidden" name="conversacionId" value={c.id} />
            <button type="submit">Devolver al bot</button>
          </form>
        </>
      ) : null}
    </main>
  );
}
