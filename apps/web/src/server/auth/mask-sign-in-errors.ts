const SIGN_IN_EMAIL_PATH = "/sign-in/email";
const GENERIC_SIGN_IN_ERROR = {
  code: "INVALID_EMAIL_OR_PASSWORD",
  message: "Invalid email or password",
};

/**
 * Better Auth itself answers an unknown email or a wrong password with
 * 401 {code: "INVALID_EMAIL_OR_PASSWORD"}, but a known, unverified email with
 * the right password gets 403 {code: "EMAIL_NOT_VERIFIED"} — a distinguishable
 * signal an attacker can use to enumerate registered (but unverified)
 * accounts. There is no supported hook to change the HTTP status of an
 * endpoint's thrown APIError (`hooks.after` can replace the response body,
 * but better-auth's dispatcher applies the originally thrown error's status
 * code regardless of what the hook returns), so this rewrites the one
 * affected response by its structured `code` field, never by matching
 * message text.
 */
export async function maskSignInEmailErrors(
  request: Request,
  response: Response,
): Promise<Response> {
  if (response.status !== 403) return response;
  if (!new URL(request.url).pathname.endsWith(SIGN_IN_EMAIL_PATH)) return response;

  let body: unknown;
  try {
    body = await response.clone().json();
  } catch {
    return response;
  }

  if (
    !body ||
    typeof body !== "object" ||
    (body as { code?: unknown }).code !== "EMAIL_NOT_VERIFIED"
  ) {
    return response;
  }

  const headers = new Headers(response.headers);
  headers.set("content-type", "application/json");
  return new Response(JSON.stringify(GENERIC_SIGN_IN_ERROR), { status: 401, headers });
}
