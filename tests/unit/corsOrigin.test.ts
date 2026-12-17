import { describe, expect, it } from "vitest";
import { isAllowedOrigin, isForeignWrite } from "../../src/utils/corsOrigin.js";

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

  it("refuses the local address for any environment name it does not know", () => {
    expect(isAllowedOrigin("http://localhost:3000", "Production")).toBe(false);
    expect(isAllowedOrigin("http://localhost:3000", "prod")).toBe(false);
    expect(isAllowedOrigin("http://localhost:3000", "staging")).toBe(false);
    expect(isAllowedOrigin("http://localhost:3000", "")).toBe(false);
  });

  it("refuses spelling variants of the real addresses", () => {
    expect(isAllowedOrigin("https://WWW.unilakekids.com", "production")).toBe(
      false
    );
    expect(isAllowedOrigin("https://www.unilakekids.com/", "production")).toBe(
      false
    );
    expect(
      isAllowedOrigin("https://user@www.unilakekids.com", "production")
    ).toBe(false);
  });
});

describe("writes from a page on another address", () => {
  const evil = "https://evil.example";
  it("refuses a change sent from an address that is not ours", () => {
    for (const method of ["POST", "PUT", "PATCH", "DELETE", "post"]) {
      expect(isForeignWrite(evil, method, "production")).toBe(true);
    }
  });

  it("lets a read from any address through to the normal cross-site rules", () => {
    for (const method of ["GET", "HEAD", "OPTIONS"]) {
      expect(isForeignWrite(evil, method, "production")).toBe(false);
    }
  });

  it("lets our own addresses change data", () => {
    expect(
      isForeignWrite("https://www.unilakekids.com", "POST", "production")
    ).toBe(false);
    expect(
      isForeignWrite("https://unilakekids.com", "DELETE", "production")
    ).toBe(false);
  });

  it("never refuses a request that has no Origin header", () => {
    expect(isForeignWrite(undefined, "POST", "production")).toBe(false);
    expect(isForeignWrite("", "POST", "production")).toBe(false);
  });

  it("refuses a change from the local address in production only", () => {
    expect(isForeignWrite("http://localhost:3000", "POST", "production")).toBe(
      true
    );
    expect(isForeignWrite("http://localhost:3000", "POST", "development")).toBe(
      false
    );
  });
});

describe("cross-site marked requests", () => {
  it("refuses data-changing requests and admin reads marked cross-site", async () => {
    const { isCrossSiteRequest } = await import("../../src/utils/corsOrigin.js");
    expect(isCrossSiteRequest("cross-site", "POST", "/api/user/x")).toBe(true);
    expect(isCrossSiteRequest("cross-site", "delete", "/api/public/x")).toBe(true);
    expect(isCrossSiteRequest("cross-site", "GET", "/api/admin/orders/1/label")).toBe(true);
    expect(isCrossSiteRequest("cross-site", "GET", "/api/admin")).toBe(true);
  });

  it("ignores letter case in the admin path", async () => {
    const { isCrossSiteRequest } = await import("../../src/utils/corsOrigin.js");
    expect(isCrossSiteRequest("cross-site", "GET", "/API/ADMIN/orders/x")).toBe(true);
    expect(isCrossSiteRequest("cross-site", "GET", "/Api/admin")).toBe(true);
    expect(isCrossSiteRequest("cross-site", "GET", "/Api/Administrator")).toBe(false);
  });

  it("refuses every read under the admin routes, a preflight included", async () => {
    const { isCrossSiteRequest } = await import("../../src/utils/corsOrigin.js");
    expect(isCrossSiteRequest("cross-site", "OPTIONS", "/api/admin/x")).toBe(true);
  });

  it("allows everything else", async () => {
    const { isCrossSiteRequest } = await import("../../src/utils/corsOrigin.js");
    expect(isCrossSiteRequest("cross-site", "GET", "/api/public/comics")).toBe(false);
    expect(isCrossSiteRequest("cross-site", "GET", "/api/administrator")).toBe(false);
    expect(isCrossSiteRequest("same-site", "POST", "/api/admin/x")).toBe(false);
    expect(isCrossSiteRequest("none", "POST", "/api/admin/x")).toBe(false);
    expect(isCrossSiteRequest(undefined, "POST", "/api/admin/x")).toBe(false);
  });
});
