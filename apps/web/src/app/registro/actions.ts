"use server";

import { redirect } from "next/navigation";
import { getAuth } from "@/server/auth/instance";

function errorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : "";
  if (/password/i.test(message)) {
    return "La contraseña tiene que tener al menos 10 caracteres.";
  }
  return "No pudimos crear la cuenta. Revisá los datos e intentá de nuevo.";
}

export async function signUpAction(formData: FormData) {
  const email = String(formData.get("email") ?? "").trim();
  const password = String(formData.get("password") ?? "");
  const name = String(formData.get("name") ?? "").trim();

  if (!email || !password) {
    redirect("/registro?error=Completá el email y la contraseña.");
  }

  try {
    await getAuth().api.signUpEmail({ body: { email, password, name } });
  } catch (error) {
    redirect(`/registro?error=${encodeURIComponent(errorMessage(error))}`);
  }

  redirect(`/verificar-email?email=${encodeURIComponent(email.toLowerCase())}`);
}
