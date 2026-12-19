import Link from "next/link";
import { signUpAction } from "./actions";

export default async function RegistroPage({
  searchParams,
}: {
  searchParams: Promise<{ error?: string }>;
}) {
  const { error } = await searchParams;

  return (
    <main>
      <h1>Creá tu cuenta en Turnia</h1>
      {error ? <p role="alert">{error}</p> : null}
      <form action={signUpAction}>
        <label>
          Nombre
          <input type="text" name="name" autoComplete="name" required />
        </label>
        <label>
          Email
          <input type="email" name="email" autoComplete="email" required />
        </label>
        <label>
          Contraseña (mínimo 10 caracteres)
          <input
            type="password"
            name="password"
            autoComplete="new-password"
            minLength={10}
            required
          />
        </label>
        <button type="submit">Crear cuenta</button>
      </form>
      <p>
        ¿Ya tenés cuenta? <Link href="/ingresar">Ingresá acá</Link>.
      </p>
    </main>
  );
}
