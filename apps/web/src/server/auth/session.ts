import { getAuth } from "./instance";

export function getCurrentSession(requestHeaders: Headers) {
  return getAuth().api.getSession({ headers: requestHeaders });
}

export interface PanelSession {
  user: { emailVerified: boolean };
}

/** `/panel` requires a session for a verified usuario; everything else redirects. */
export function hasVerifiedSession(session: PanelSession | null): boolean {
  return session !== null && session.user.emailVerified === true;
}
