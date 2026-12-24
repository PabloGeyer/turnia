import Link from "next/link";
import { redirect } from "next/navigation";
import { leerAlertasPanel, mensajeAlertas } from "@/server/alertas/panel";
import { getAppDb } from "@/server/db";
import { cargarPanel } from "@/server/negocios/panel";
import { formatearFechaHora, leerZonaNegocio } from "@/server/panel/formato";
import {
  confirmarCodigoAction,
  guardarCelularAction,
  guardarPreferenciasAction,
  pedirCodigoAction,
} from "./actions";

export const dynamic = "force-dynamic";

const DIAS = ["domingo", "lunes", "martes", "miércoles", "jueves", "viernes", "sábado"];
const HORAS = Array.from({ length: 24 }, (_, h) => h);
const hora = (h: number) => `${String(h).padStart(2, "0")}:00`;
const estado = (activa: boolean) => (activa ? "Activada" : "Desactivada");

function SelectHora({
  nombre,
  valor,
  etiqueta,
}: {
  nombre: string;
  valor: number;
  etiqueta: string;
}) {
  return (
    <label>
      {etiqueta}{" "}
      <select name={nombre} defaultValue={String(valor)}>
        {HORAS.map((h) => (
          <option key={h} value={h}>
            {hora(h)}
          </option>
        ))}
      </select>
    </label>
  );
}

export default async function AlertasPage({
  searchParams,
}: {
  searchParams: Promise<{ r?: string; i?: string }>;
}) {
  const sp = await searchParams;
  const aviso = mensajeAlertas(sp.r, sp.i !== undefined ? Number(sp.i) : undefined);
  const { usuario, activo } = await cargarPanel();
  if (!activo) redirect("/panel");
  const esOwner = activo.rol === "owner";
  const v = await leerAlertasPanel(getAppDb(), { usuarioId: usuario.id, negocioId: activo.id });
  const p = v.preferencias;
  const zona = await leerZonaNegocio(getAppDb(), { usuarioId: usuario.id, negocioId: activo.id });

  return (
    <main>
      <p>
        <Link href="/panel">← Panel</Link>
      </p>
      <h1>Alertas · {activo.nombre}</h1>
      {aviso ? <p role={aviso.tipo === "error" ? "alert" : "status"}>{aviso.texto}</p> : null}

      <p>
        Las alertas te llegan por WhatsApp, desde el número de tu negocio a tu celular personal.
        Solo salen cuando tu celular está verificado y el WhatsApp del negocio está conectado.
      </p>
      <ul>
        <li>
          Celular del dueño: {v.celularVerificado ? "verificado" : "sin verificar"}
          {esOwner && v.celularVerificadoAt
            ? ` (${formatearFechaHora(v.celularVerificadoAt, zona)})`
            : ""}
        </li>
        <li>
          WhatsApp del negocio:{" "}
          {v.whatsappConectado ? (
            "conectado"
          ) : (
            <>
              no conectado (<Link href="/panel/whatsapp">conectalo</Link>)
            </>
          )}
        </li>
      </ul>

      {esOwner ? (
        <>
          <h2>Tu celular</h2>
          <form action={guardarCelularAction}>
            <label>
              Celular{" "}
              <input
                type="tel"
                name="celular"
                autoComplete="tel"
                placeholder="11 5555-0000"
                maxLength={40}
                defaultValue={v.celular ?? ""}
                required
              />
            </label>{" "}
            <button type="submit">{v.celular ? "Cambiar celular" : "Guardar celular"}</button>
          </form>
          {v.celular && !v.celularVerificado ? (
            <>
              <p>Para verificarlo te mandamos un código de 6 dígitos por WhatsApp.</p>
              <form action={pedirCodigoAction}>
                <button type="submit">Enviar código</button>
              </form>
              <form action={confirmarCodigoAction}>
                <label>
                  Código{" "}
                  <input
                    type="text"
                    name="codigo"
                    inputMode="numeric"
                    autoComplete="one-time-code"
                    pattern="[0-9 ]{6,10}"
                    maxLength={10}
                    required
                  />
                </label>{" "}
                <button type="submit">Confirmar código</button>
              </form>
            </>
          ) : null}

          <h2>Qué alertas querés recibir</h2>
          <form action={guardarPreferenciasAction}>
            <fieldset>
              <legend>En el momento</legend>
              <label>
                <input type="checkbox" name="senaRecibida" defaultChecked={p.senaRecibida} /> Seña
                recibida
              </label>
              <br />
              <label>
                <input type="checkbox" name="turnoCancelado" defaultChecked={p.turnoCancelado} />{" "}
                Turno cancelado
              </label>
              <br />
              <label>
                <input type="checkbox" name="algoAndaMal" defaultChecked={p.algoAndaMal} /> Algo
                anda mal (WhatsApp o Mercado Pago desconectado, reembolso que no se pudo hacer)
              </label>
            </fieldset>
            <fieldset>
              <legend>Resumen diario con los turnos del día</legend>
              <label>
                <input type="checkbox" name="resumenDiario" defaultChecked={p.resumenDiario} />{" "}
                Activado
              </label>
              <br />
              <SelectHora nombre="resumenDiarioHora" valor={p.resumenDiarioHora} etiqueta="Hora" />
            </fieldset>
            <fieldset>
              <legend>Resumen semanal con recomendación</legend>
              <label>
                <input type="checkbox" name="resumenSemanal" defaultChecked={p.resumenSemanal} />{" "}
                Activado
              </label>
              <br />
              <label>
                Día{" "}
                <select name="resumenSemanalDia" defaultValue={String(p.resumenSemanalDia)}>
                  {DIAS.map((d, i) => (
                    <option key={d} value={i}>
                      {d}
                    </option>
                  ))}
                </select>
              </label>{" "}
              <SelectHora
                nombre="resumenSemanalHora"
                valor={p.resumenSemanalHora}
                etiqueta="Hora"
              />
            </fieldset>
            <fieldset>
              <legend>Recordatorio a tus clientes</legend>
              <SelectHora
                nombre="recordatorioHora"
                valor={p.recordatorioHora}
                etiqueta="Se manda el día anterior a las"
              />
            </fieldset>
            <button type="submit">Guardar alertas</button>
          </form>
        </>
      ) : (
        <>
          <h2>Alertas del negocio</h2>
          <p>Solo el dueño puede cambiarlas. Así están hoy:</p>
          <ul>
            <li>Seña recibida: {estado(p.senaRecibida)}</li>
            <li>Turno cancelado: {estado(p.turnoCancelado)}</li>
            <li>Algo anda mal: {estado(p.algoAndaMal)}</li>
            <li>
              Resumen diario: {estado(p.resumenDiario)}
              {p.resumenDiario ? ` (${hora(p.resumenDiarioHora)})` : ""}
            </li>
            <li>
              Resumen semanal: {estado(p.resumenSemanal)}
              {p.resumenSemanal
                ? ` (${DIAS[p.resumenSemanalDia] ?? ""} ${hora(p.resumenSemanalHora)})`
                : ""}
            </li>
            <li>Recordatorio a clientes: el día anterior a las {hora(p.recordatorioHora)}</li>
          </ul>
        </>
      )}
    </main>
  );
}
