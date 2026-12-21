import { getDatabaseUrl } from "@turnia/db";
import { ensureTestRoles } from "@turnia/db/testing";

/** Roles are cluster-wide: create them once before the integration tests migrate their own databases. */
export default async function setup(): Promise<void> {
  await ensureTestRoles(getDatabaseUrl());
}
