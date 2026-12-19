import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import * as schema from "./schema.js";

const DEFAULT_LOCAL_DATABASE_URL = "postgres://turnia:turnia@localhost:5432/turnia";

export function getDatabaseUrl(): string {
  const url = process.env.DATABASE_URL;
  if (url) return url;
  if (process.env.NODE_ENV === "production") {
    throw new Error("DATABASE_URL must be set in production");
  }
  return DEFAULT_LOCAL_DATABASE_URL;
}

export function createDb(connectionString: string = getDatabaseUrl()) {
  const pool = new Pool({ connectionString });
  return { db: drizzle(pool, { schema }), pool };
}
