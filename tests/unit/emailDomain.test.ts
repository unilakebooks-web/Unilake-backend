import { describe, it, expect, vi } from "vitest";

vi.mock("../../src/config/env.js", () => ({
  config: { nodeEnv: "test", email: { resendApiKey: "x" } },
}));

import { emailDomain } from "../../src/lib/email.js";

describe("emailDomain", () => {
  it("returns only the part after the @", () => {
    expect(emailDomain("parent@example.com")).toBe("example.com");
  });

  it("returns unknown when there is no @", () => {
    expect(emailDomain("not-an-address")).toBe("unknown");
  });
});
