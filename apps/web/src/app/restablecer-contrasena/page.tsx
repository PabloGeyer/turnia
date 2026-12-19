import { resetPasswordAction } from "./actions";

export default async function RestablecerContrasenaPage({
  searchParams,
}: {
  searchParams: Promise<{ token?: string; error?: string }>;
}) {
  const { token, error } = await searchParams;

  if (!token) {
    return (
      <main>
        <h1>Restablecer contraseña</h1>
        <p>El link no es válido. Pedí uno nuevo desde "Olvidé mi contraseña".</p>
      </main>
    );
  }

  return (
    <main>
      <h1>Restablecer contraseña</h1>
      {error ? <p role="alert">{error}</p> : null}
      <form action={resetPasswordAction}>
        <input type="hidden" name="token" value={token} />
        <label>
          Contraseña nueva (mínimo 10 caracteres)
          <input
            type="password"
            name="password"
            autoComplete="new-password"
            minLength={10}
            required
          />
        </label>
        <button type="submit">Restablecer contraseña</button>
      </form>
    </main>
  );
}
