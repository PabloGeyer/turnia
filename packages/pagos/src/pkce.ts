import { createHash, randomBytes } from "node:crypto";

/** PKCE (RFC 7636, S256). Mercado Pago lo soporta de forma opcional en OAuth. */
export function generarPkce(): { codeVerifier: string; codeChallenge: string } {
  const codeVerifier = randomBytes(48).toString("base64url");
  const codeChallenge = createHash("sha256").update(codeVerifier).digest("base64url");
  return { codeVerifier, codeChallenge };
}
