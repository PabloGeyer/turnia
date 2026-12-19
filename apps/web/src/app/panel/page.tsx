import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { getCurrentSession, hasVerifiedSession } from "@/server/auth/session";

export default async function PanelPage() {
  const session = await getCurrentSession(await headers());
  if (!hasVerifiedSession(session)) {
    redirect("/ingresar");
  }

  return (
    <main>
      <h1>Panel</h1>
      <p>Hola, {session?.user.name ?? session?.user.email}.</p>
    </main>
  );
}
