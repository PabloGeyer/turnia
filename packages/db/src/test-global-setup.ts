import { getDatabaseUrl } from "./client.js";
import { ensureTestRoles } from "./test-utils.js";

/**
 * Roles are cluster-wide, but test files migrate their own databases in
 * parallel; create them once, before any test file runs (see ensureTestRoles).
 */
export default async function setup(): Promise<void> {
  await ensureTestRoles(getDatabaseUrl());
}
