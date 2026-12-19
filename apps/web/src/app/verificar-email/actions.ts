"use server";

import { redirect } from "next/navigation";
import { getAuth } from "@/server/auth/instance";

export async function resendVerificationAction(formData: FormData) {
  const email = String(formData.get("email") ?? "").trim();
  if (email) {
    try {
      await getAuth().api.sendVerificationEmail({ body: { email } });
    } catch {
      // Same response whether or not the email exists or is already verified.
    }
  }
  redirect(`/verificar-email?email=${encodeURIComponent(email.toLowerCase())}&reenviado=1`);
}
