import Link from "next/link";
import { getAuth } from "@/server/auth/instance";
import { resendVerificationAction } from "./actions";

export default async function VerificarEmailPage({
  searchParams,
}: {
  searchParams: Promise<{ token?: string; email?: string; reenviado?: string }>;
}) {
  const { token, email, reenviado } = await searchParams;

  if (token) {
    let verified = false;
    try {
      await getAuth().api.verifyEmail({ query: { token } });
      verified = true;
    } catch {
      verified = false;
    }

    return (
      <main>
        <h1>Verificación de email</h1>
        {verified ? (
          <>
            <p>Tu cuenta quedó verificada. Ya podés ingresar.</p>
            <Link href="/ingresar">Ingresar</Link>
          </>
        ) : (
          <>
            <p>El link no es válido o venció.</p>
            <Link href="/verificar-email">Pedir uno nuevo</Link>
          </>
        )}
      </main>
    );
  }

  return (
    <main>
      <h1>Confirmá tu cuenta</h1>
      <p>Te mandamos un email para confirmar tu cuenta. Revisá tu casilla.</p>
      {reenviado ? <p>Te lo volvimos a mandar.</p> : null}
      <form action={resendVerificationAction}>
        <label>
          Email
          <input type="email" name="email" defaultValue={email ?? ""} required />
        </label>
        <button type="submit">Reenviar email de verificación</button>
      </form>
    </main>
  );
}
