/**
 * Liveness probe for the container HEALTHCHECK / Coolify. Answers a fixed body with no data (no versions,
 * no dependency status, nothing about the environment) and is never cached.
 */
export const dynamic = "force-dynamic";

export function GET(): Response {
  return Response.json({ status: "ok" }, { headers: { "Cache-Control": "no-store" } });
}
