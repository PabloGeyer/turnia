"use client";

import { useEffect, useRef, useState } from "react";
import {
  elegirTipoGrabacion,
  formatearSegundos,
  MAX_BYTES_AUDIO,
  MAX_SEGUNDOS_AUDIO,
  mimeBase,
} from "../../../lib/asistente/audio";

type Estado = "libre" | "grabando" | "transcribiendo";

const MENSAJES = {
  sinSoporte: "Tu navegador no permite grabar audio. Escribí el mensaje.",
  denegado:
    "No pudimos acceder al micrófono. Dale permiso en el navegador (ícono del candado) y probá de nuevo.",
  sinMicrofono: "No encontramos un micrófono conectado.",
  generico: "No pudimos grabar el audio. Probá de nuevo o escribí el mensaje.",
  grande: "El audio es demasiado grande. Grabá uno más corto.",
  red: "No pudimos transcribir el audio. Probá de nuevo o escribí el mensaje.",
} as const;

function errorDeMicrofono(error: unknown): string {
  const nombre = error instanceof DOMException ? error.name : "";
  if (nombre === "NotAllowedError" || nombre === "SecurityError") return MENSAJES.denegado;
  if (nombre === "NotFoundError" || nombre === "OverconstrainedError") return MENSAJES.sinMicrofono;
  return MENSAJES.generico;
}

/**
 * Botón de micrófono: graba (hasta 2 minutos), sube el audio para transcribirlo y entrega el texto
 * a `onTranscripcion`. Nunca envía nada: el comerciante revisa el texto y lo manda como mensaje.
 */
export function Microfono({
  deshabilitado,
  onTranscripcion,
}: {
  deshabilitado: boolean;
  onTranscripcion: (texto: string) => void;
}) {
  const [estado, setEstado] = useState<Estado>("libre");
  const [segundos, setSegundos] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const grabadora = useRef<MediaRecorder | null>(null);
  const flujo = useRef<MediaStream | null>(null);
  const temporizador = useRef<ReturnType<typeof setInterval> | null>(null);
  const descartar = useRef(false);

  function soltarMicrofono() {
    if (temporizador.current) clearInterval(temporizador.current);
    temporizador.current = null;
    for (const pista of flujo.current?.getTracks() ?? []) pista.stop();
    flujo.current = null;
  }

  // Al salir de la página se corta la grabación y se suelta el micrófono (no se sube nada).
  useEffect(
    () => () => {
      descartar.current = true;
      if (grabadora.current?.state === "recording") grabadora.current.stop();
      soltarMicrofono();
    },
    [],
  );

  async function subir(blob: Blob, tipo: string) {
    setEstado("transcribiendo");
    try {
      const resp = await fetch("/api/asistente/audio", {
        method: "POST",
        headers: { "Content-Type": tipo },
        body: blob,
      });
      const cuerpo = (await resp.json().catch(() => null)) as {
        texto?: unknown;
        mensaje?: unknown;
      } | null;
      if (resp.ok && typeof cuerpo?.texto === "string") onTranscripcion(cuerpo.texto);
      else setError(typeof cuerpo?.mensaje === "string" ? cuerpo.mensaje : MENSAJES.red);
    } catch {
      setError(MENSAJES.red);
    } finally {
      setEstado("libre");
    }
  }

  async function empezar() {
    setError(null);
    if (typeof MediaRecorder === "undefined" || !navigator.mediaDevices?.getUserMedia) {
      setError(MENSAJES.sinSoporte);
      return;
    }
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch (e) {
      setError(errorDeMicrofono(e));
      return;
    }
    flujo.current = stream;
    descartar.current = false;

    const tipo = elegirTipoGrabacion((t) => MediaRecorder.isTypeSupported(t));
    let rec: MediaRecorder;
    try {
      rec = new MediaRecorder(stream, tipo ? { mimeType: tipo } : undefined);
    } catch {
      soltarMicrofono();
      setError(MENSAJES.generico);
      return;
    }
    const partes: Blob[] = [];
    rec.ondataavailable = (e) => {
      if (e.data.size > 0) partes.push(e.data);
    };
    rec.onerror = () => {
      descartar.current = true;
      soltarMicrofono();
      setEstado("libre");
      setError(MENSAJES.generico);
    };
    rec.onstop = () => {
      soltarMicrofono();
      if (descartar.current) return;
      const tipoFinal = mimeBase(rec.mimeType) || mimeBase(tipo) || "audio/webm";
      const blob = new Blob(partes, { type: tipoFinal });
      if (blob.size === 0) {
        setEstado("libre");
        setError(MENSAJES.generico);
      } else if (blob.size > MAX_BYTES_AUDIO) {
        setEstado("libre");
        setError(MENSAJES.grande);
      } else {
        void subir(blob, tipoFinal);
      }
    };

    grabadora.current = rec;
    setSegundos(0);
    setEstado("grabando");
    rec.start();
    const inicio = Date.now();
    temporizador.current = setInterval(() => {
      const s = Math.floor((Date.now() - inicio) / 1000);
      setSegundos(s);
      if (s >= MAX_SEGUNDOS_AUDIO && rec.state === "recording") rec.stop();
    }, 250);
  }

  function parar() {
    if (grabadora.current?.state === "recording") grabadora.current.stop();
  }

  return (
    <span>
      {estado === "libre" ? (
        <button type="button" onClick={empezar} disabled={deshabilitado}>
          🎤 Grabar audio
        </button>
      ) : null}
      {estado === "grabando" ? (
        <>
          <span role="status">
            ● Grabando {formatearSegundos(segundos)} / {formatearSegundos(MAX_SEGUNDOS_AUDIO)}
          </span>{" "}
          <button type="button" onClick={parar}>
            ■ Detener
          </button>
        </>
      ) : null}
      {estado === "transcribiendo" ? <span role="status">Transcribiendo el audio…</span> : null}
      {error ? <p role="alert">{error}</p> : null}
    </span>
  );
}
