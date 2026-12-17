import { describe, expect, it } from "vitest";
import { isAllowedOrigin } from "../../src/utils/corsOrigin.js";

describe("allowed website origins", () => {
  it("allows the production website addresses", () => {
    expect(isAllowedOrigin("https://www.unilakekids.com", "production")).toBe(
      true
    );
    expect(isAllowedOrigin("https://unilakekids.com", "production")).toBe(true);
  });

  it("refuses look-alike preview addresses", () => {
    expect(
      isAllowedOrigin(
        "https://unilake-frontend-abc123.vercel.app",
        "production"
      )
    ).toBe(false);
    expect(
      isAllowedOrigin(
        "https://unilake-frontend-abc123.vercel.app",
        "development"
      )
    ).toBe(false);
  });

  it("refuses near matches of the real addresses", () => {
    expect(
      isAllowedOrigin("https://www.unilakekids.com.evil.example", "production")
    ).toBe(false);
    expect(isAllowedOrigin("https://evil-unilakekids.com", "production")).toBe(
      false
    );
    expect(isAllowedOrigin("http://www.unilakekids.com", "production")).toBe(
      false
    );
    expect(
      isAllowedOrigin("https://www.unilakekids.com:8443", "production")
    ).toBe(false);
  });

  it("allows the local address only outside production", () => {
    expect(isAllowedOrigin("http://localhost:3000", "development")).toBe(true);
    expect(isAllowedOrigin("http://localhost:3000", "test")).toBe(true);
    expect(isAllowedOrigin("http://localhost:3000", "production")).toBe(false);
  });

  it("refuses an empty or unknown value", () => {
    expect(isAllowedOrigin("", "production")).toBe(false);
    expect(isAllowedOrigin("null", "production")).toBe(false);
  });
});
