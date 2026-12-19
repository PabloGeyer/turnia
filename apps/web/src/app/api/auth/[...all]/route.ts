import { getAuth } from "@/server/auth/instance";

// Not toNextJsHandler(getAuth()): that would call getAuth() (and its
// production env guards) at module load time, which also runs during
// `next build`'s page-data collection, before any real request exists.
function handle(request: Request) {
  return getAuth().handler(request);
}

export const GET = handle;
export const POST = handle;
