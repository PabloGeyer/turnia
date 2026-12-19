import { getAuth } from "@/server/auth/instance";
import { maskSignInEmailErrors } from "@/server/auth/mask-sign-in-errors";

// Not toNextJsHandler(getAuth()): that would call getAuth() (and its
// production env guards) at module load time, which also runs during
// `next build`'s page-data collection, before any real request exists.
async function handle(request: Request) {
  const response = await getAuth().handler(request);
  return maskSignInEmailErrors(request, response);
}

export const GET = handle;
export const POST = handle;
