"use server";

import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { getAppDb } from "@/server/db";
import { cargarPanel } from "@/server/negocios/panel";
import { claveWhatsAppDesdeEnv } from "@/server/whatsapp/clave";
import { desconectarWaCuenta } from "@/server/whatsapp/cuenta";
import { COOKIE_SIGNUP, opcionesCookieSignup } from "@/server/whatsapp/estado-signup";
import type { CodigoWa } from "@/server/whatsapp/mensajes";
import {
  configSdkDesdeEnv,
  prepararNumeroFalso,
  proveedorWhatsApp,
} from "@/server/whatsapp/runtime";
import { iniciarSignup } from "@/server/whatsapp/signup";

export type InicioSignup =
  | { ok: false; codigo: CodigoWa }
  | {
      ok: true;
      state: string;
      /** Modo simulado: no hay ventana de Meta, el navegador cierra el flujo con estos datos. */
      falso: { wabaId: string; phoneNumberId: string } | null;
      sdk: { appId: string; configId: string; graphVersion: string } | null;
    };

/**
 * Server action (Next.js exige el mismo origen). Solo el dueño: emite el `state` ligado a usuario +
 * negocio, lo guarda en una cookie cifrada y se lo da al navegador para el Embedded Signup. El
 * usuario y el negocio salen de la sesión, nunca del formulario.
 */
export async function iniciarSignupAction(): Promise<InicioSignup> {
  const { usuario, activo } = await cargarPanel();
  if (!activo) redirect("/panel");
  try {
    const conf = proveedorWhatsApp();
    const sdk = conf.modo === "real" ? configSdkDesdeEnv(process.env) : null;
    if (conf.modo === "real" && !sdk) return { ok: false, codigo: "config" };
    const r = iniciarSignup({
      usuarioId: usuario.id,
      negocioId: activo.id,
      rol: activo.rol,
      clave: claveWhatsAppDesdeEnv(process.env),
      ahora: new Date(),
    });
    if (!r.ok) return { ok: false, codigo: r.codigo };
    (await cookies()).set(COOKIE_SIGNUP, r.cookie, opcionesCookieSignup());
    return { ok: true, state: r.state, falso: prepararNumeroFalso(conf, activo.id), sdk };
  } catch {
    return { ok: false, codigo: "config" };
  }
}

export async function desconectarWhatsAppAction(): Promise<void> {
  const { usuario, activo } = await cargarPanel();
  if (!activo) redirect("/panel");
  if (activo.rol !== "owner") redirect("/panel/whatsapp?wa=solo_owner");
  let destino = "/panel/whatsapp?wa=desconectado";
  try {
    await desconectarWaCuenta(getAppDb(), { usuarioId: usuario.id, negocioId: activo.id });
  } catch {
    destino = "/panel/whatsapp?wa=error";
  }
  redirect(destino);
}
