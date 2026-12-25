import { describe, expect, it } from "vitest";
import { GET } from "./route";

describe("GET /api/salud", () => {
  it("answers a fixed body with no data and is never cached", async () => {
    const res = GET();
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toEqual({ status: "ok" });
  });
});
