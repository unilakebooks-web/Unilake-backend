import { describe, it, expect, vi } from "vitest";
import { Writable } from "node:stream";
import pino from "pino";

vi.mock("../../src/config/env.js", () => ({ config: { nodeEnv: "test" } }));

// Records the options the real logger hands to pino, so a test can prove the
// shared redaction settings are what the logger actually uses.
const pinoOptions = vi.hoisted(() => ({ seen: undefined as any }));
vi.mock("pino", async (importOriginal) => {
  const real = (await importOriginal()) as { default: any };
  const wrapped = ((opts: object, ...rest: unknown[]) => {
    pinoOptions.seen = opts;
    return real.default(opts, ...rest);
  }) as any;
  return { default: wrapped };
});

import { logRedaction, logger } from "../../src/lib/logger.js";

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
  it("is the setting the real logger is created with", () => {
    expect(logger).toBeDefined();
    expect(pinoOptions.seen.redact).toBe(logRedaction);
  });

  it("keeps a plain body field readable, as in a RunPod error", () => {
    const out = logOnce({ status: 500, body: "worker out of memory" });
    expect(out).toContain("worker out of memory");
  });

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

describe("log redaction of an error body", () => {
  it("hides the raw request text carried by a body-parser error", () => {
    const err = Object.assign(new SyntaxError("Unexpected token"), {
      type: "entity.parse.failed",
      status: 400,
      body: '{"email":"parent@example.com","phone":"9876543210",',
    });
    const direct = logOnce(err as unknown as object);
    const nested = logOnce({ err });
    for (const out of [direct, nested]) {
      expect(out).not.toContain("parent@example.com");
      expect(out).not.toContain("9876543210");
      expect(out).toContain("Unexpected token");
    }
  });
});
