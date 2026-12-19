import { describe, expect, it } from "vitest";
import { hasVerifiedSession } from "./session";

describe("hasVerifiedSession (protección de /panel)", () => {
  it("rechaza cuando no hay sesión", () => {
    expect(hasVerifiedSession(null)).toBe(false);
  });

  it("rechaza una sesión de un usuario sin verificar", () => {
    expect(hasVerifiedSession({ user: { emailVerified: false } })).toBe(false);
  });

  it("acepta una sesión de un usuario verificado", () => {
    expect(hasVerifiedSession({ user: { emailVerified: true } })).toBe(true);
  });
});
