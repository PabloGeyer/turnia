import Link from "next/link";
import { redirect } from "next/navigation";
import {
  avisoDeUrl,
  etiquetaMotivo,
  listarBandeja,
  ordenarBandeja,
} from "@/server/conversaciones/bandeja";
import { getAppDb } from "@/server/db";
import { cargarPanel } from "@/server/negocios/panel";

export const dynamic = "force-dynamic";

const fecha = new Intl.DateTimeFormat("es-AR", {
  dateStyle: "short",
  timeStyle: "short",
  timeZone: "America/Argentina/Buenos_Aires",
});

export default async function ConversacionesPage({
  searchParams,
}: {
  searchParams: Promise<{ r?: string }>;
}) {
  const aviso = avisoDeUrl((await searchParams).r);
  const { usuario, activo } = await cargarPanel();
  if (!activo) redirect("/panel");
  const lista = ordenarBandeja(
    await listarBandeja(getAppDb(), { usuarioId: usuario.id, negocioId: activo.id }),
  );

  return (
    <main>
      <p>
        <Link href="/panel">← Panel</Link>
      </p>
      <h1>Conversaciones · {activo.nombre}</h1>
      {aviso ? <p role={aviso.tipo === "error" ? "alert" : "status"}>{aviso.texto}</p> : null}
      {lista.length === 0 ? (
        <p>Todavía no hay conversaciones.</p>
      ) : (
        <ul>
          {lista.map((c) => {
            const requiereAtencion = c.estado === "humano" && c.tomadaPor === null;
            return (
              <li key={c.id}>
                <Link href={`/panel/conversaciones/${c.id}`}>
                  {c.clienteNombre ?? c.clienteTelefono}
                </Link>{" "}
                {requiereAtencion ? (
                  <strong>⚠ Necesita a una persona · {etiquetaMotivo(c.derivadaMotivo)}</strong>
                ) : c.estado === "humano" ? (
                  <span>
                    {c.tomadaPor === usuario.id ? "La tenés vos" : "La tiene otra persona"}
                  </span>
                ) : (
                  <span>Atiende el bot</span>
                )}
                {c.ultimoMensaje ? (
                  <>
                    {" "}
                    · {fecha.format(c.ultimoMensaje.creadoAt)}
                    <br />
                    <span style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>
                      {(c.ultimoMensaje.contenido ?? "(sin texto)").slice(0, 120)}
                    </span>
                  </>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}
    </main>
  );
}
