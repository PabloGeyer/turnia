import { describe, expect, it } from "vitest";
import { CORE_PACKAGE } from "./index.js";

describe("@turnia/core", () => {
  it("exposes its package name", () => {
    expect(CORE_PACKAGE).toBe("@turnia/core");
  });
});
