import { crearProveedoresDesdeEnv } from "@turnia/ai";
import Link from "next/link";
import { redirect } from "next/navigation";
import { avisoModoPrueba } from "../../../lib/asistente/audio";
import { puedeAplicar } from "../../../lib/asistente/permisos";
import { cargarPanel } from "../../../server/negocios/panel";
import { Chat } from "./chat";

export const dynamic = "force-dynamic";

export default async function AsistentePage() {
  const { activo } = await cargarPanel();
  if (!activo) redirect("/panel");
  const { llm, stt } = crearProveedoresDesdeEnv();
  const aviso = avisoModoPrueba({ llm: llm.modo, stt: stt.modo });

  return (
    <main>
      <p>
        <Link href="/panel">← Volver al panel</Link>
      </p>
      <h1>Asistente de {activo.nombre}</h1>
      {aviso ? <p role="status">{aviso}</p> : null}
      <p>
        Contale cómo trabajás (servicios, profesionales, horarios, seña, días cerrados) y el
        asistente arma una propuesta. Antes de cambiar nada vas a ver qué cambia y vas a tener que
        confirmarlo.
      </p>
      {puedeAplicar(activo.rol) ? null : (
        <p role="note">
          Sos parte del equipo: podés charlar con el asistente, pero solo el dueño puede aplicar
          cambios.
        </p>
      )}
      <Chat puedeAplicar={puedeAplicar(activo.rol)} />
    </main>
  );
}
