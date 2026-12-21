import { describe, expect, it } from "vitest";
import { redirectUriDesdeEnv } from "./conectar";

describe("redirectUriDesdeEnv", () => {
  it("usa BETTER_AUTH_URL, con default local", () => {
    expect(redirectUriDesdeEnv({ BETTER_AUTH_URL: "https://app.turnia.test/" })).toBe(
      "https://app.turnia.test/api/pagos/mp/callback",
    );
    expect(redirectUriDesdeEnv({})).toBe("http://localhost:3000/api/pagos/mp/callback");
  });
  it("MP_REDIRECT_URI tiene prioridad", () => {
    expect(
      redirectUriDesdeEnv({
        BETTER_AUTH_URL: "https://a.test",
        MP_REDIRECT_URI: "https://b.test/cb",
      }),
    ).toBe("https://b.test/cb");
  });
});
