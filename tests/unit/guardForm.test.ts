import { describe, it, expect, vi, beforeEach } from "vitest";

const settings = vi.hoisted(() => ({ usageLimitIpEnabled: false }));
const store = vi.hoisted(() => ({
  counts: new Map<string, number>(),
  down: false,
}));
const redis = vi.hoisted(() => ({
  set: vi.fn(async (key: string, value: number) => {
    if (store.down) throw new Error("redis down");
    if (!store.counts.has(key)) store.counts.set(key, value);
    return "OK";
  }),
  incr: vi.fn(async (key: string) => {
    if (store.down) throw new Error("redis down");
    const next = (store.counts.get(key) ?? 0) + 1;
    store.counts.set(key, next);
    return next;
  }),
  ttl: vi.fn(async () => 1800),
}));

vi.mock("../../src/config/env.js", () => ({ config: settings }));
vi.mock("../../src/lib/redis.js", () => ({ redisClient: redis }));
vi.mock("../../src/services/notification.service.js", () => ({}));
vi.mock("../../src/lib/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { guardForm } from "../../src/middlewares/guardForm.js";
import { TooManyRequestsError } from "../../src/utils/errors.js";
import { createFeedbackSchema } from "../../src/validators/feedback.schema.js";
import { createContactEnquirySchema } from "../../src/validators/contactEnquiry.schema.js";
import {
  FORM_BUSY_MESSAGE,
  FORM_DAILY_CAP,
  FORM_STALE_MESSAGE,
  USAGE_LIMITS,
} from "../../src/config/usageLimits.js";

const feedbackBody = (extra: Record<string, unknown> = {}) => ({
  name: "Asha",
  message: "More animal stories please",
  formAgeMs: 9000,
  ...extra,
});

function run(
  form: "feedbackForm" | "contactForm" | "newsletterForm",
  body: Record<string, unknown>,
  ip = "1.2.3.4"
) {
  const req = {
    body,
    headers: { "x-forwarded-for": ip },
    socket: {},
  } as never as { body: Record<string, unknown> };
  const json = vi.fn();
  const res = { status: vi.fn(() => ({ json })) } as never;
  const next = vi.fn();
  return guardForm(form)(req as never, res, next).then(() => ({
    req,
    res: res as unknown as { status: ReturnType<typeof vi.fn> },
    json,
    next,
  }));
}

beforeEach(() => {
  vi.clearAllMocks();
  store.counts.clear();
  store.down = false;
  settings.usageLimitIpEnabled = false;
});

describe("feedback and contact schemas", () => {
  it("accepts a normal feedback message, emoji and other scripts included", () => {
    const r = createFeedbackSchema.safeParse(
      feedbackBody({ message: "कहानियाँ बहुत अच्छी हैं 😀" })
    );
    expect(r.success).toBe(true);
  });

  it("caps feedback name at 100 and message at 2000", () => {
    expect(
      createFeedbackSchema.safeParse(feedbackBody({ name: "a".repeat(100) }))
        .success
    ).toBe(true);
    expect(
      createFeedbackSchema.safeParse(feedbackBody({ name: "a".repeat(101) }))
        .success
    ).toBe(false);
    expect(
      createFeedbackSchema.safeParse(
        feedbackBody({ message: "a".repeat(2000) })
      ).success
    ).toBe(true);
    expect(
      createFeedbackSchema.safeParse(
        feedbackBody({ message: "a".repeat(2001) })
      ).success
    ).toBe(false);
  });

  it("caps contact name at 100 and email at 254", () => {
    const base = {
      name: "Asha",
      email: "a@b.co",
      phone: "9876543210",
      message: "Hi",
    };
    expect(createContactEnquirySchema.safeParse(base).success).toBe(true);
    expect(
      createContactEnquirySchema.safeParse({ ...base, name: "a".repeat(101) })
        .success
    ).toBe(false);
    const longEmail = `${"a".repeat(64)}@${"b".repeat(63)}.${"c".repeat(63)}.${"d".repeat(63)}.com`;
    expect(longEmail.length).toBeGreaterThan(254);
    expect(
      createContactEnquirySchema.safeParse({ ...base, email: longEmail })
        .success
    ).toBe(false);
  });

  it("accepts the spam fields but they are optional", () => {
    expect(createFeedbackSchema.safeParse(feedbackBody()).success).toBe(true);
    const r = createFeedbackSchema.safeParse(
      feedbackBody({ confirm_ref: "", formAgeMs: 9000 })
    );
    expect(r.success).toBe(true);
    expect(
      createFeedbackSchema.safeParse(feedbackBody({ formAgeMs: "soon" }))
        .success
    ).toBe(false);
  });
});

describe("guardForm discards scripts quietly", () => {
  it("answers 201 and does not continue when the hidden field is filled", async () => {
    const { next, res, json } = await run(
      "feedbackForm",
      feedbackBody({ confirm_ref: "x" })
    );
    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(201);
    const sent = json.mock.calls[0]![0];
    expect(sent.success).toBe(true);
    expect(sent.data.id).toBeTruthy();
    expect(sent.data.confirm_ref).toBeUndefined();
    expect(redis.incr).not.toHaveBeenCalled();
  });

  it("discards a form sent in under 1 second", async () => {
    const { next, res } = await run(
      "contactForm",
      feedbackBody({ formAgeMs: 999 })
    );
    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(201);
  });

  it("lets a form open for 1 second or more through and removes the extra fields", async () => {
    const { next, req } = await run(
      "feedbackForm",
      feedbackBody({ formAgeMs: 1000, confirm_ref: "  " })
    );
    expect(next).toHaveBeenCalledWith();
    expect(req.body).toEqual({
      name: "Asha",
      message: "More animal stories please",
    });
  });

  it("tells a sender without the open time to refresh, and counts nothing", async () => {
    const { next, res } = await run(
      "feedbackForm",
      feedbackBody({ formAgeMs: undefined })
    );
    expect(next.mock.calls[0]![0]).toMatchObject({
      statusCode: 400,
      message: FORM_STALE_MESSAGE,
    });
    expect(res.status).not.toHaveBeenCalled();
    expect(store.counts.size).toBe(0);
  });
});

describe("guardForm limits", () => {
  it("does not count addresses while the address switch is off", async () => {
    for (let i = 0; i <= USAGE_LIMITS.feedbackForm.max; i++) {
      const { next } = await run("feedbackForm", feedbackBody());
      expect(next).toHaveBeenCalledWith();
    }
  });

  it("allows the hourly number from one address and refuses the next when the switch is on", async () => {
    settings.usageLimitIpEnabled = true;
    for (let i = 0; i < USAGE_LIMITS.feedbackForm.max; i++) {
      const { next } = await run("feedbackForm", feedbackBody());
      expect(next).toHaveBeenCalledWith();
    }
    const { next } = await run("feedbackForm", feedbackBody());
    const err = next.mock.calls[0]![0] as TooManyRequestsError;
    expect(err).toBeInstanceOf(TooManyRequestsError);
    expect(err.statusCode).toBe(429);
    expect(err.message).toBe(FORM_BUSY_MESSAGE);
    expect(err.message).toContain("email");
    expect(err.retryAfterSeconds).toBe(1800);
  });

  it("counts different addresses and different forms separately", async () => {
    settings.usageLimitIpEnabled = true;
    for (let i = 0; i < USAGE_LIMITS.feedbackForm.max; i++) await run("feedbackForm", feedbackBody());
    const other = await run("feedbackForm", feedbackBody(), "5.6.7.8");
    expect(other.next).toHaveBeenCalledWith();
    const contact = await run("contactForm", feedbackBody());
    expect(contact.next).toHaveBeenCalledWith();
  });

  it("treats the same IPv6 network as one address", async () => {
    settings.usageLimitIpEnabled = true;
    for (let i = 0; i < USAGE_LIMITS.feedbackForm.max; i++) {
      await run("feedbackForm", feedbackBody(), `2001:db8:1:2:${i}::1`);
    }
    const { next } = await run(
      "feedbackForm",
      feedbackBody(),
      "2001:db8:1:2:ffff::9"
    );
    expect(next.mock.calls[0]![0]).toBeInstanceOf(TooManyRequestsError);
  });

  it("stops at the daily cap even with the address switch off", async () => {
    store.counts.set("usage:feedbackFormDaily:all", FORM_DAILY_CAP);
    const { next } = await run("feedbackForm", feedbackBody());
    const err = next.mock.calls[0]![0] as TooManyRequestsError;
    expect(err).toBeInstanceOf(TooManyRequestsError);
    expect(err.message).toBe(FORM_BUSY_MESSAGE);
    // the other form has its own cap
    const contact = await run("contactForm", feedbackBody());
    expect(contact.next).toHaveBeenCalledWith();
  });

  it("does not count discarded submissions toward the daily cap", async () => {
    await run("feedbackForm", feedbackBody({ confirm_ref: "x" }));
    expect(store.counts.size).toBe(0);
  });

  it("lets everything through when Redis is down", async () => {
    store.down = true;
    settings.usageLimitIpEnabled = true;
    const { next } = await run("feedbackForm", feedbackBody());
    expect(next).toHaveBeenCalledWith();
  });

  describe("the newsletter form", () => {
    it("answers a bot that fills the hidden field exactly as a real signup, and never reaches the handler", async () => {
      const { res, json, next } = await run("newsletterForm", {
        email: "a@example.com",
        sourcePage: "home-footer",
        formAgeMs: 9000,
        confirm_ref: "bot",
      });
      expect(res.status).toHaveBeenCalledWith(200);
      expect(json).toHaveBeenCalledWith({ success: true, data: { status: "CHECK_YOUR_EMAIL" } });
      expect(next).not.toHaveBeenCalled();
    });

    it("answers a script that sends the form too fast the same way", async () => {
      const { res, json, next } = await run("newsletterForm", {
        email: "a@example.com",
        sourcePage: "p",
        formAgeMs: 50,
      });
      expect(res.status).toHaveBeenCalledWith(200);
      expect(json.mock.calls[0]![0].data).toEqual({ status: "CHECK_YOUR_EMAIL" });
      expect(next).not.toHaveBeenCalled();
    });

    it("lets a real signup through", async () => {
      const { next } = await run("newsletterForm", { email: "a@example.com", sourcePage: "p", formAgeMs: 9000 });
      expect(next).toHaveBeenCalledWith();
    });
  });
});
