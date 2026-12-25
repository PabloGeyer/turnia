import { describe, expect, it } from "vitest";
import { getMigratorDatabaseUrl } from "./client.js";

describe("getMigratorDatabaseUrl", () => {
  it("uses MIGRATOR_DATABASE_URL when set", () => {
    expect(
      getMigratorDatabaseUrl({
        NODE_ENV: "production",
        MIGRATOR_DATABASE_URL: "postgres://m@h/db",
        DATABASE_URL: "postgres://app@h/db",
      }),
    ).toBe("postgres://m@h/db");
  });

  it("never falls back to DATABASE_URL in production (the app login does not own the schema)", () => {
    expect(() =>
      getMigratorDatabaseUrl({ NODE_ENV: "production", DATABASE_URL: "postgres://app@h/db" }),
    ).toThrow("MIGRATOR_DATABASE_URL must be set in production");
  });

  it("falls back to DATABASE_URL, then the local default, outside production", () => {
    expect(getMigratorDatabaseUrl({ DATABASE_URL: "postgres://x@h/db" })).toBe("postgres://x@h/db");
    expect(getMigratorDatabaseUrl({})).toBe("postgres://turnia:turnia@localhost:5432/turnia");
  });
});
