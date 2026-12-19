"use server";

import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { getAuth } from "@/server/auth/instance";

const GENERIC_LOGIN_ERROR = "Revisá el email y la contraseña.";

export async function signInAction(formData: FormData) {
  const email = String(formData.get("email") ?? "").trim();
  const password = String(formData.get("password") ?? "");

  if (!email || !password) {
    redirect(`/ingresar?error=${encodeURIComponent(GENERIC_LOGIN_ERROR)}`);
  }

  try {
    await getAuth().api.signInEmail({ body: { email, password } });
  } catch {
    // Never distinguish "wrong password" from "unknown email" or
    // "email not verified": any of these looks identical from the outside.
    redirect(`/ingresar?error=${encodeURIComponent(GENERIC_LOGIN_ERROR)}`);
  }

  redirect("/panel");
}

export async function signInWithGoogleAction() {
  const { url } = await getAuth().api.signInSocial({
    body: { provider: "google", callbackURL: "/panel" },
  });
  if (url) redirect(url);
  redirect(`/ingresar?error=${encodeURIComponent("No pudimos iniciar el ingreso con Google.")}`);
}

export async function sendMagicLinkAction(formData: FormData) {
  const email = String(formData.get("email") ?? "").trim();
  if (!email) {
    redirect(`/ingresar?error=${encodeURIComponent("Ingresá tu email.")}`);
  }

  try {
    await getAuth().api.signInMagicLink({
      body: { email, callbackURL: "/panel" },
      headers: await headers(),
    });
  } catch {
    // Same response whether or not the email exists.
  }

  redirect("/ingresar?magic=enviado");
}
