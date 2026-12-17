import { describe, it, expect, vi } from "vitest";
import { Writable } from "node:stream";
import pino from "pino";

vi.mock("../../src/config/env.js", () => ({ config: { nodeEnv: "test" } }));

import { logRedaction } from "../../src/lib/logger.js";

function logOnce(record: object, message = "test line"): string {
  let out = "";
  const sink = new Writable({
    write(chunk, _enc, cb) {
      out += chunk.toString();
      cb();
    },
  });
  pino({ redact: logRedaction }, sink).info(record, message);
  return out;
}

describe("log redaction", () => {
  it("hides an email, a phone and a cookie", () => {
    const out = logOnce({
      email: "parent@example.com",
      phone: "9876543210",
      req: {
        headers: {
          cookie: "session=abc123",
          authorization: "Bearer secret-value",
        },
      },
    });
    expect(out).not.toContain("parent@example.com");
    expect(out).not.toContain("9876543210");
    expect(out).not.toContain("abc123");
    expect(out).not.toContain("secret-value");
    expect(out).toContain("[Redacted]");
  });

  it("hides nested shipping fields and keeps other fields", () => {
    const out = logOnce({
      orderId: "ord-1",
      order: {
        session: {
          shippingName: "Asha Rao",
          shippingLine1: "12 Hill Road",
          shippingPhone: "9000000000",
          notificationEmail: "a@b.in",
        },
      },
    });
    expect(out).not.toContain("Asha Rao");
    expect(out).not.toContain("12 Hill Road");
    expect(out).not.toContain("9000000000");
    expect(out).not.toContain("a@b.in");
    expect(out).toContain("ord-1");
  });

  it("hides a request body and a token", () => {
    const out = logOnce({
      req: { body: { childName: "Mira" } },
      token: "tok-999",
    });
    expect(out).not.toContain("Mira");
    expect(out).not.toContain("tok-999");
  });
});
