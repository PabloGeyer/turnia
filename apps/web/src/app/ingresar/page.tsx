import Link from "next/link";
import { sendMagicLinkAction, signInAction, signInWithGoogleAction } from "./actions";

const googleEnabled = Boolean(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET);

export default async function IngresarPage({
  searchParams,
}: {
  searchParams: Promise<{ error?: string; magic?: string }>;
}) {
  const { error, magic } = await searchParams;

  return (
    <main>
      <h1>Ingresá a Turnia</h1>
      {error ? <p role="alert">{error}</p> : null}
      {magic ? (
        <p>Si el email existe, te mandamos un link para ingresar. Revisá tu casilla.</p>
      ) : null}

      <form action={signInAction}>
        <h2>Con contraseña</h2>
        <label>
          Email
          <input type="email" name="email" autoComplete="email" required />
        </label>
        <label>
          Contraseña
          <input type="password" name="password" autoComplete="current-password" required />
        </label>
        <button type="submit">Ingresar</button>
      </form>

      <form action={sendMagicLinkAction}>
        <h2>Con link mágico</h2>
        <label>
          Email
          <input type="email" name="email" autoComplete="email" required />
        </label>
        <button type="submit">Mandarme un link para ingresar</button>
      </form>

      {googleEnabled ? (
        <form action={signInWithGoogleAction}>
          <button type="submit">Ingresar con Google</button>
        </form>
      ) : null}

      <p>
        <Link href="/olvide-contrasena">¿Olvidaste tu contraseña?</Link>
      </p>
      <p>
        ¿No tenés cuenta? <Link href="/registro">Creá una</Link>.
      </p>
    </main>
  );
}
