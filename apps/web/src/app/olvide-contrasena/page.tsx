import { requestPasswordResetAction } from "./actions";

export default async function OlvideContrasenaPage({
  searchParams,
}: {
  searchParams: Promise<{ enviado?: string }>;
}) {
  const { enviado } = await searchParams;

  return (
    <main>
      <h1>Recuperar contraseña</h1>
      {enviado ? (
        <p>
          Si el email está registrado, te mandamos instrucciones para restablecer la contraseña.
        </p>
      ) : (
        <form action={requestPasswordResetAction}>
          <label>
            Email
            <input type="email" name="email" autoComplete="email" required />
          </label>
          <button type="submit">Enviar instrucciones</button>
        </form>
      )}
    </main>
  );
}
