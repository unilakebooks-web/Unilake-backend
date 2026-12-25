import { describe, it, expect } from "vitest";
import { safeUrl } from "../../src/utils/safeUrl.js";

describe("safeUrl", () => {
  it("replaces a share token and keeps the rest of the path", () => {
    expect(safeUrl("/api/public/shares/abc123TOKEN/pages/2/image")).toBe(
      "/api/public/shares/[Redacted]/pages/2/image"
    );
    expect(safeUrl("/api/public/shares/abc123TOKEN")).toBe(
      "/api/public/shares/[Redacted]"
    );
  });

  it("replaces an unsubscribe token", () => {
    expect(safeUrl("/api/public/email/unsubscribe/secretvalue")).not.toContain(
      "secretvalue"
    );
  });

  it("replaces a book review link token, for a read and for a send", () => {
    expect(safeUrl("/api/public/review-link/abc123TOKEN")).toBe(
      "/api/public/review-link/[Redacted]"
    );
    expect(safeUrl("/api/public/review-link/abc123TOKEN?x=1")).toBe(
      "/api/public/review-link/[Redacted]?x=[Redacted]"
    );
    expect(safeUrl("/api/public/Review-Link/abc123TOKEN/")).not.toContain(
      "abc123TOKEN"
    );
  });

  it("replaces a session id", () => {
    const out = safeUrl(
      "/api/public/sessions/3f2b8c1e-9a4d-4e7b-8c11-0123456789ab/share"
    );
    expect(out).toBe("/api/public/sessions/[Redacted]/share");
  });

  it("keeps query names but not values", () => {
    const out = safeUrl(
      "/ws?sessionId=3f2b8c1e-9a4d-4e7b-8c11-0123456789ab&token=xyz"
    );
    expect(out).toBe("/ws?sessionId=[Redacted]&token=[Redacted]");
  });

  it("leaves a plain path alone and handles empty input", () => {
    expect(safeUrl("/api/public/comics")).toBe("/api/public/comics");
    expect(safeUrl("/health?")).toBe("/health");
    expect(safeUrl(undefined)).toBe("");
  });

  it("replaces an uppercase UUID and several UUIDs in one URL", () => {
    const a = "3F2B8C1E-9A4D-4E7B-8C11-0123456789AB";
    const b = "11111111-2222-3333-4444-555555555555";
    expect(safeUrl(`/api/public/sessions/${a}/share`)).toBe("/api/public/sessions/[Redacted]/share");
    const out = safeUrl(`/x/${a}/y/${b}/z`);
    expect(out).not.toContain(a);
    expect(out).not.toContain(b);
  });

  it("replaces tokens whatever the case of the path word", () => {
    expect(safeUrl("/api/public/Shares/abc123TOKEN/pages")).not.toContain("abc123TOKEN");
    expect(safeUrl("/api/public/email/UNSUBSCRIBE/secretvalue")).not.toContain("secretvalue");
  });

  it("handles a query without = and a trailing slash", () => {
    expect(safeUrl("/ws?flag&token=xyz")).not.toContain("xyz");
    // A query name with no = is kept and given a hidden value.
    expect(safeUrl("/ws?flag")).toBe("/ws?flag=[Redacted]");
    expect(safeUrl("/api/public/shares/abc123TOKEN/")).toBe("/api/public/shares/[Redacted]/");
  });

  it("returns fast for a very long input", () => {
    const long = "/api/public/shares/" + "a".repeat(200000) + "?x=" + "1".repeat(200000);
    const start = Date.now();
    const out = safeUrl(long);
    expect(Date.now() - start).toBeLessThan(500);
    expect(out).not.toContain("aaaaaaaaaa");
  });
});
