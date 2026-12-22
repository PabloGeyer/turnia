"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import type { InicioSignup } from "./actions";

type Inicio = typeof import("./actions")["iniciarSignupAction"];

interface FBSdk {
  init(o: { appId: string; autoLogAppEvents: boolean; xfbml: boolean; version: string }): void;
  login(
    cb: (r: { authResponse?: { code?: string } | null }) => void,
    o: Record<string, unknown>,
  ): void;
}
declare global {
  interface Window {
    FB?: FBSdk;
    fbAsyncInit?: () => void;
  }
}

const ORIGENES_META = ["https://www.facebook.com", "https://web.facebook.com"];
const ESPERA_MAX_MS = 5 * 60 * 1000;

function cargarSdk(sdk: { appId: string; graphVersion: string }): Promise<FBSdk> {
  return new Promise((resolve, reject) => {
    const listo = () => {
      if (!window.FB) return reject(new Error("sdk"));
      window.FB.init({
        appId: sdk.appId,
        autoLogAppEvents: true,
        xfbml: false,
        version: sdk.graphVersion,
      });
      resolve(window.FB);
    };
    if (window.FB) return listo();
    window.fbAsyncInit = listo;
    const s = document.createElement("script");
    s.src = "https://connect.facebook.net/en_US/sdk.js";
    s.async = true;
    s.crossOrigin = "anonymous";
    s.onerror = () => reject(new Error("sdk"));
    document.body.appendChild(s);
  });
}

/** Espera a la vez el `code` del login y el evento FINISH (con waba_id y phone_number_id) de Meta. */
function esperarSignup(
  fb: FBSdk,
  configId: string,
): Promise<{ code: string; wabaId: string; phoneNumberId?: string } | "cancelado"> {
  return new Promise((resolve) => {
    let code: string | undefined;
    let datos: { wabaId: string; phoneNumberId?: string } | undefined;
    const fin = (r: Parameters<typeof resolve>[0]) => {
      window.removeEventListener("message", alMensaje);
      clearTimeout(timer);
      resolve(r);
    };
    const revisar = () => {
      if (code && datos) fin({ code, ...datos });
    };
    const alMensaje = (e: MessageEvent) => {
      // Solo mensajes que vienen realmente de Meta.
      if (!ORIGENES_META.includes(e.origin) || typeof e.data !== "string") return;
      try {
        const d = JSON.parse(e.data) as {
          type?: string;
          event?: string;
          data?: { waba_id?: unknown; phone_number_id?: unknown };
        };
        if (d.type !== "WA_EMBEDDED_SIGNUP") return;
        if (d.event === "FINISH" && typeof d.data?.waba_id === "string") {
          datos = {
            wabaId: d.data.waba_id,
            ...(typeof d.data.phone_number_id === "string"
              ? { phoneNumberId: d.data.phone_number_id }
              : {}),
          };
          revisar();
        } else if (d.event === "CANCEL") {
          fin("cancelado");
        }
      } catch {
        // mensaje que no es de Embedded Signup
      }
    };
    const timer = setTimeout(() => fin("cancelado"), ESPERA_MAX_MS);
    window.addEventListener("message", alMensaje);
    fb.login(
      (r) => {
        if (r.authResponse?.code) {
          code = r.authResponse.code;
          revisar();
        } else fin("cancelado");
      },
      {
        config_id: configId,
        response_type: "code",
        override_default_response_type: true,
        extras: { setup: {}, featureType: "", sessionInfoVersion: "3" },
      },
    );
  });
}

/**
 * Botón de conexión. En modo real abre el Embedded Signup de Meta (SDK de JavaScript); en modo
 * simulado cierra el flujo con un código de prueba. En los dos casos el servidor es quien valida
 * el `state`, canjea el código y guarda la cuenta (`POST /api/whatsapp/signup`).
 */
export function ConectarWhatsApp({ iniciar, etiqueta }: { iniciar: Inicio; etiqueta: string }) {
  const router = useRouter();
  const [ocupado, setOcupado] = useState(false);

  async function terminar(codigo: string) {
    router.replace(`/panel/whatsapp?wa=${encodeURIComponent(codigo)}`);
    router.refresh();
  }

  async function conectar() {
    setOcupado(true);
    try {
      const inicio: InicioSignup = await iniciar();
      if (!inicio.ok) return await terminar(inicio.codigo);
      let cuerpo: Record<string, string>;
      if (inicio.falso) {
        cuerpo = { state: inicio.state, code: "falso-code", ...inicio.falso };
      } else if (inicio.sdk) {
        let r: Awaited<ReturnType<typeof esperarSignup>>;
        try {
          r = await esperarSignup(await cargarSdk(inicio.sdk), inicio.sdk.configId);
        } catch {
          return await terminar("sdk");
        }
        if (r === "cancelado") return await terminar("cancelado");
        cuerpo = { state: inicio.state, ...r };
      } else {
        return await terminar("config");
      }
      const res = await fetch("/api/whatsapp/signup", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(cuerpo),
      });
      const { codigo } = (await res.json().catch(() => ({ codigo: "error" }))) as {
        codigo?: string;
      };
      await terminar(typeof codigo === "string" ? codigo : "error");
    } catch {
      await terminar("error");
    } finally {
      setOcupado(false);
    }
  }

  return (
    <button type="button" onClick={conectar} disabled={ocupado}>
      {ocupado ? "Conectando…" : etiqueta}
    </button>
  );
}
