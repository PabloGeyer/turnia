import { describe, expect, it } from "vitest";
import {
  avisoModoPrueba,
  elegirTipoGrabacion,
  formatearSegundos,
  MAX_BYTES_AUDIO,
  MAX_SEGUNDOS_AUDIO,
  mimeBase,
  tipoAudioPermitido,
} from "./audio";

describe("límites de audio", () => {
  it("10 MB y 2 minutos", () => {
    expect(MAX_BYTES_AUDIO).toBe(10 * 1024 * 1024);
    expect(MAX_SEGUNDOS_AUDIO).toBe(120);
  });
});

describe("tipoAudioPermitido / mimeBase", () => {
  it("normaliza parámetros y mayúsculas", () => {
    expect(mimeBase("Audio/WebM; codecs=opus")).toBe("audio/webm");
    expect(mimeBase(null)).toBe("");
  });
  it("acepta los formatos de grabación y rechaza el resto", () => {
    for (const t of [
      "audio/webm",
      "audio/webm;codecs=opus",
      "audio/ogg",
      "audio/mp4",
      "audio/mpeg",
      "audio/wav",
    ]) {
      expect(tipoAudioPermitido(t)).toBe(true);
    }
    for (const t of [
      "text/plain",
      "application/json",
      "video/webm",
      "audio/x-evil",
      "",
      null,
      "audio/webm/../x",
      "image/png",
    ]) {
      expect(tipoAudioPermitido(t)).toBe(false);
    }
  });
});

describe("elegirTipoGrabacion", () => {
  it("prefiere webm/opus y cae a lo que soporte el navegador", () => {
    expect(elegirTipoGrabacion(() => true)).toBe("audio/webm;codecs=opus");
    expect(elegirTipoGrabacion((t) => t === "audio/mp4")).toBe("audio/mp4");
    expect(elegirTipoGrabacion(() => false)).toBeUndefined();
  });
});

describe("formatearSegundos", () => {
  it("mm:ss", () => {
    expect(formatearSegundos(0)).toBe("0:00");
    expect(formatearSegundos(75)).toBe("1:15");
    expect(formatearSegundos(120)).toBe("2:00");
  });
});

describe("avisoModoPrueba", () => {
  it("avisa cuando el modelo, la transcripción o ambos son falsos", () => {
    expect(avisoModoPrueba({ llm: "real", stt: "real" })).toBeNull();
    expect(avisoModoPrueba({ llm: "falso", stt: "real" })).toBe(
      "Modo de prueba: el asistente usa respuestas simuladas",
    );
    expect(avisoModoPrueba({ llm: "real", stt: "falso" })).toBe(
      "Modo de prueba: la transcripción de audio es simulada",
    );
    expect(avisoModoPrueba({ llm: "falso", stt: "falso" })).toBe(
      "Modo de prueba: el asistente usa respuestas simuladas y la transcripción de audio es simulada",
    );
  });
});
