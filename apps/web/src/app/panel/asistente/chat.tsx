"use client";

import type { Cambio, ConfigNegocio } from "@turnia/core";
import { type FormEvent, useRef, useState, useTransition } from "react";
import { parsearEvento } from "../../../lib/asistente/eventos";
import {
  MAX_CARACTERES,
  MAX_MENSAJES,
  type MensajeChat,
  validarConversacion,
} from "../../../lib/asistente/limites";
import { aplicarCambiosAction } from "./actions";
import { Microfono } from "./microfono";
import { ListaCambios } from "./propuesta";

interface PropuestaPendiente {
  propuesta: ConfigNegocio;
  version: string;
  cambios: Cambio[];
  resumen?: string;
}

interface Aplicado {
  cambios: Cambio[];
  desactivados: { entidad: string; clave: string; nombre: string; turnosFuturos: number }[];
}

interface ErrorAplicar {
  mensaje: string;
  detalles: string[];
}

const ERROR_RED = "No pudimos comunicarnos con el asistente. Probá de nuevo.";

export function Chat({ puedeAplicar }: { puedeAplicar: boolean }) {
  const [mensajes, setMensajes] = useState<MensajeChat[]>([]);
  const [texto, setTexto] = useState("");
  const [enviando, setEnviando] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pendiente, setPendiente] = useState<PropuestaPendiente | null>(null);
  const [aplicado, setAplicado] = useState<Aplicado | null>(null);
  const [errorAplicar, setErrorAplicar] = useState<ErrorAplicar | null>(null);
  const [transcrito, setTranscrito] = useState(false);
  const [aplicando, iniciarAplicar] = useTransition();
  const abortar = useRef<AbortController | null>(null);

  // Cada turno suma mi mensaje y la respuesta: tiene que quedar lugar para el próximo.
  const llena = mensajes.length + 1 > MAX_MENSAJES;
  const largo = texto.length;
  const excede = largo > MAX_CARACTERES;
  const puedeEnviar = !enviando && !llena && !excede && texto.trim() !== "";

  /** La transcripción va al cuadro para que el comerciante la revise y la edite; no se envía sola. */
  function recibirTranscripcion(t: string) {
    setTexto((actual) => (actual.trim() ? `${actual.trimEnd()} ${t}` : t));
    setTranscrito(true);
  }

  function reiniciar() {
    abortar.current?.abort();
    setMensajes([]);
    setTexto("");
    setTranscrito(false);
    setError(null);
    setPendiente(null);
    setAplicado(null);
    setErrorAplicar(null);
    setEnviando(false);
  }

  async function enviar(e: FormEvent) {
    e.preventDefault();
    if (!puedeEnviar) return;
    const nuevo: MensajeChat = { rol: "usuario", texto: texto.trim() };
    const historial = [...mensajes, nuevo];
    const invalida = validarConversacion(historial);
    if (invalida) {
      setError(invalida);
      return;
    }

    setError(null);
    setPendiente(null);
    setAplicado(null);
    setErrorAplicar(null);
    setTexto("");
    setTranscrito(false);
    setEnviando(true);
    setMensajes([...historial, { rol: "asistente", texto: "" }]);

    const control = new AbortController();
    abortar.current = control;
    const poner = (t: string) =>
      setMensajes((m) => [...m.slice(0, -1), { rol: "asistente", texto: t }]);
    // Si algo falla, el mensaje del comerciante vuelve al cuadro para reintentar.
    const deshacer = (mensaje: string) => {
      setMensajes(mensajes);
      setTexto(nuevo.texto);
      setError(mensaje);
    };

    let acumulado = "";
    let terminado = false;
    try {
      const resp = await fetch("/api/asistente", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mensajes: historial }),
        signal: control.signal,
      });
      if (!resp.ok || !resp.body) {
        const cuerpo = (await resp.json().catch(() => null)) as { mensaje?: unknown } | null;
        deshacer(typeof cuerpo?.mensaje === "string" ? cuerpo.mensaje : ERROR_RED);
        return;
      }

      const lector = resp.body.getReader();
      const decodificador = new TextDecoder();
      let resto = "";
      const procesar = (linea: string) => {
        const ev = parsearEvento(linea);
        if (!ev) return;
        if (ev.t === "texto") {
          acumulado += ev.d;
          poner(acumulado);
        } else if (ev.t === "error") {
          terminado = true;
          deshacer(ev.mensaje);
        } else {
          terminado = true;
          poner((ev.texto || ev.resumen || "Listo.").slice(0, MAX_CARACTERES));
          if (ev.propuesta && ev.cambios.length > 0) {
            setPendiente({
              propuesta: ev.propuesta,
              version: ev.version,
              cambios: ev.cambios,
              ...(ev.resumen ? { resumen: ev.resumen } : {}),
            });
          }
        }
      };
      for (;;) {
        const { done, value } = await lector.read();
        if (done) break;
        resto += decodificador.decode(value, { stream: true });
        const lineas = resto.split("\n");
        resto = lineas.pop() ?? "";
        for (const l of lineas) if (l) procesar(l);
      }
      if (resto) procesar(resto);
      if (!terminado) deshacer(ERROR_RED);
    } catch {
      if (!control.signal.aborted) deshacer(ERROR_RED);
    } finally {
      if (abortar.current === control) {
        abortar.current = null;
        setEnviando(false);
      }
    }
  }

  function aplicar() {
    if (!pendiente || aplicando) return;
    const { propuesta, version } = pendiente;
    setErrorAplicar(null);
    iniciarAplicar(async () => {
      try {
        const r = await aplicarCambiosAction(propuesta, version);
        if (r.ok) {
          setAplicado({ cambios: r.cambios, desactivados: r.desactivados });
          setPendiente(null);
        } else {
          setErrorAplicar({ mensaje: r.mensaje, detalles: r.detalles });
        }
      } catch {
        setErrorAplicar({
          mensaje: "No pudimos aplicar los cambios. Probá de nuevo en un rato.",
          detalles: [],
        });
      }
    });
  }

  return (
    <section aria-label="Chat con el asistente">
      <div aria-live="polite">
        {mensajes.length === 0 ? (
          <p>
            <em>
              Por ejemplo: "Tengo una peluquería, somos dos, trabajamos de martes a sábado" o
              "agregá el servicio de alisado, 2 h, $35.000".
            </em>
          </p>
        ) : null}
        <ul>
          {mensajes.map((m, i) => (
            <li key={i}>
              <strong>{m.rol === "usuario" ? "Vos" : "Asistente"}:</strong>{" "}
              <span style={{ whiteSpace: "pre-wrap" }}>
                {m.texto || (enviando && i === mensajes.length - 1 ? "Escribiendo…" : "")}
              </span>
            </li>
          ))}
        </ul>
      </div>

      {error ? <p role="alert">{error}</p> : null}

      {pendiente ? (
        <section aria-label="Propuesta de cambios">
          <h2>Propuesta de cambios</h2>
          {pendiente.resumen ? <p>{pendiente.resumen}</p> : null}
          <p>
            <small>
              Armada sobre la versión <code>{pendiente.version}</code> de tu configuración.
            </small>
          </p>
          <ListaCambios cambios={pendiente.cambios} />
          {errorAplicar ? (
            <div role="alert">
              <p>{errorAplicar.mensaje}</p>
              {errorAplicar.detalles.length > 0 ? (
                <ul>
                  {errorAplicar.detalles.map((d) => (
                    <li key={d}>{d}</li>
                  ))}
                </ul>
              ) : null}
            </div>
          ) : null}
          {puedeAplicar ? (
            <button type="button" onClick={aplicar} disabled={aplicando}>
              {aplicando ? "Aplicando…" : "Aplicar cambios"}
            </button>
          ) : (
            <p role="note">Solo el dueño del negocio puede aplicar estos cambios.</p>
          )}{" "}
          <button type="button" onClick={() => setPendiente(null)} disabled={aplicando}>
            Descartar
          </button>
        </section>
      ) : null}

      {aplicado ? (
        <section aria-label="Cambios aplicados" role="status">
          <h2>Cambios aplicados</h2>
          <ListaCambios cambios={aplicado.cambios} />
          {aplicado.desactivados.length > 0 ? (
            <>
              <h3>Quedaron inactivos (tienen turnos)</h3>
              <ul>
                {aplicado.desactivados.map((d) => (
                  <li key={`${d.entidad}-${d.clave}`}>
                    {d.entidad === "servicio" ? "Servicio" : "Profesional"} {d.nombre}: no se borró
                    porque tiene turnos
                    {d.turnosFuturos > 0
                      ? ` (${d.turnosFuturos} ${d.turnosFuturos === 1 ? "futuro" : "futuros"})`
                      : ""}
                    ; quedó inactivo.
                  </li>
                ))}
              </ul>
            </>
          ) : null}
        </section>
      ) : null}

      {llena ? (
        <p role="status">
          La conversación llegó al límite de {MAX_MENSAJES} mensajes. Empezá una nueva para seguir.
        </p>
      ) : null}

      <form onSubmit={enviar}>
        <label>
          Tu mensaje
          <textarea
            name="mensaje"
            value={texto}
            onChange={(e) => {
              setTexto(e.target.value);
              setTranscrito(false);
            }}
            rows={4}
            disabled={llena}
            aria-describedby="contador-mensaje"
          />
        </label>
        {transcrito ? (
          <p role="status">
            <small>Transcripción del audio: revisala, corregila si hace falta y enviala.</small>
          </p>
        ) : null}
        <p id="contador-mensaje">
          <small>
            {largo}/{MAX_CARACTERES}
            {excede ? " — el mensaje es demasiado largo" : ""}
          </small>
        </p>
        <button type="submit" disabled={!puedeEnviar}>
          {enviando ? "Enviando…" : "Enviar"}
        </button>{" "}
        <button type="button" onClick={reiniciar}>
          Empezar de nuevo
        </button>{" "}
        <Microfono deshabilitado={llena || enviando} onTranscripcion={recibirTranscripcion} />
      </form>
    </section>
  );
}
