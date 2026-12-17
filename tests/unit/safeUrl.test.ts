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
});
