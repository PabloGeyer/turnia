"use server";

import { redirect } from "next/navigation";
import { getAuth } from "@/server/auth/instance";

function errorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : "";
  if (/password/i.test(message)) {
    return "La contraseña tiene que tener al menos 10 caracteres.";
  }
  return "El link no es válido o venció. Pedí uno nuevo.";
}

export async function resetPasswordAction(formData: FormData) {
  const token = String(formData.get("token") ?? "");
  const newPassword = String(formData.get("password") ?? "");

  if (!token) {
    redirect("/olvide-contrasena");
  }

  try {
    await getAuth().api.resetPassword({ body: { newPassword, token } });
  } catch (error) {
    redirect(
      `/restablecer-contrasena?token=${encodeURIComponent(token)}&error=${encodeURIComponent(errorMessage(error))}`,
    );
  }

  redirect("/ingresar?reset=ok");
}
