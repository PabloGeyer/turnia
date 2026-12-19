"use server";

import { redirect } from "next/navigation";
import { getAuth } from "@/server/auth/instance";

export async function requestPasswordResetAction(formData: FormData) {
  const email = String(formData.get("email") ?? "").trim();
  if (email) {
    try {
      await getAuth().api.requestPasswordReset({
        body: { email, redirectTo: "/restablecer-contrasena" },
      });
    } catch {
      // Same response whether or not the email exists: never confirm it.
    }
  }
  redirect("/olvide-contrasena?enviado=1");
}
