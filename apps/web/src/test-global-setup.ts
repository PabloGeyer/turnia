import { getDatabaseUrl } from "@turnia/db";
import { ensureTestRoles } from "@turnia/db/testing";

/**
 * Roles are cluster-wide, but test files migrate their own databases in
 * parallel; create them once, before any test file runs (see ensureTestRoles).
 */
export default async function setup(): Promise<void> {
  await ensureTestRoles(getDatabaseUrl());
}
