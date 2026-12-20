import { describe, it, expect, vi, beforeEach } from "vitest";

const store = vi.hoisted(() => ({ counts: new Map<string, number>() }));
const redis = vi.hoisted(() => ({
  set: vi.fn(async (key: string, value: number) => {
    if (!store.counts.has(key)) store.counts.set(key, value);
    return "OK";
  }),
  incr: vi.fn(async (key: string) => {
    const next = (store.counts.get(key) ?? 0) + 1;
    store.counts.set(key, next);
    return next;
  }),
  ttl: vi.fn(async () => 1800),
}));

vi.mock("../../src/config/env.js", () => ({
  config: { usageLimitIpEnabled: false },
}));
vi.mock("../../src/lib/redis.js", () => ({ redisClient: redis }));
vi.mock("../../src/services/notification.service.js", () => ({}));
vi.mock("../../src/lib/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { guardForm } from "../../src/middlewares/guardForm.js";
import { createFeedbackSchema } from "../../src/validators/feedback.schema.js";
import { createContactEnquirySchema } from "../../src/validators/contactEnquiry.schema.js";

const contact = (extra: Record<string, unknown> = {}) => ({
  name: "Asha",
  email: "a@b.co",
  phone: "9876543210",
  message: "Hi",
  ...extra,
});
const feedback = (extra: Record<string, unknown> = {}) => ({
  name: "Asha",
  message: "More animal stories please",
  formAgeMs: 9000,
  ...extra,
});
const okContact = (extra: Record<string, unknown>) =>
  createContactEnquirySchema.safeParse(contact(extra)).success;
const okFeedback = (extra: Record<string, unknown>) =>
  createFeedbackSchema.safeParse(feedback(extra)).success;

async function run(body: Record<string, unknown>) {
  const req = { body, ip: "1.2.3.4" } as never as {
    body: Record<string, unknown>;
  };
  const json = vi.fn();
  const res = { status: vi.fn(() => ({ json })) } as never;
  const next = vi.fn();
  await guardForm("feedbackForm")(req as never, res, next);
  return {
    res: res as unknown as { status: ReturnType<typeof vi.fn> },
    json,
    next,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  store.counts.clear();
});

describe("contact form length limits", () => {
  it("message: 2000 passes, 2001 fails", () => {
    expect(okContact({ message: "a".repeat(2000) })).toBe(true);
    expect(okContact({ message: "a".repeat(2001) })).toBe(false);
  });

  it("phone: 20 passes, 21 fails, 7 passes, 6 fails", () => {
    expect(okContact({ phone: "1".repeat(20) })).toBe(true);
    expect(okContact({ phone: "1".repeat(21) })).toBe(false);
    expect(okContact({ phone: "1".repeat(7) })).toBe(true);
    expect(okContact({ phone: "1".repeat(6) })).toBe(false);
  });

  it("phone allows only digits, spaces and + - ( )", () => {
    expect(okContact({ phone: "+91 (98765) 43-210" })).toBe(true);
    expect(okContact({ phone: "98765abcde" })).toBe(false);
    expect(okContact({ phone: "98765.43210" })).toBe(false);
    expect(okContact({ phone: "98765#43210" })).toBe(false);
    // \d matches ASCII digits only, so other scripts' digits are refused
    expect(okContact({ phone: "९८७६५४३२१०" })).toBe(false);
  });

  it("email: a 254 character address is not refused for length, 255 is refused", () => {
    const fixed = 64 + 1 + 63 + 1 + 63 + 1;
    const build = (total: number) =>
      `${"a".repeat(64)}@${"b".repeat(63)}.${"c".repeat(63)}.${"d".repeat(total - fixed)}`;
    const at254 = build(254);
    const at255 = build(255);
    expect(at254.length).toBe(254);
    expect(at255.length).toBe(255);
    const r254 = createContactEnquirySchema.safeParse(
      contact({ email: at254 })
    );
    if (!r254.success) {
      expect(r254.error.issues.some((i) => i.code === "too_big")).toBe(false);
    }
    const r255 = createContactEnquirySchema.safeParse(
      contact({ email: at255 })
    );
    expect(r255.success).toBe(false);
  });

  it("name: 100 passes, 101 fails", () => {
    expect(okContact({ name: "a".repeat(100) })).toBe(true);
    expect(okContact({ name: "a".repeat(101) })).toBe(false);
  });
});

describe("feedback form length limits", () => {
  it("name: 100 passes, 101 fails; message: 2000 passes, 2001 fails", () => {
    expect(okFeedback({ name: "a".repeat(100) })).toBe(true);
    expect(okFeedback({ name: "a".repeat(101) })).toBe(false);
    expect(okFeedback({ message: "a".repeat(2000) })).toBe(true);
    expect(okFeedback({ message: "a".repeat(2001) })).toBe(false);
  });

  it("empty name and message fail", () => {
    expect(okFeedback({ name: "" })).toBe(false);
    expect(okFeedback({ message: "" })).toBe(false);
  });
});

describe("whitespace only text", () => {
  it("is trimmed to empty and rejected for name and message, both forms", () => {
    expect(okFeedback({ name: "   \t\n " })).toBe(false);
    expect(okFeedback({ message: "   \n  " })).toBe(false);
    expect(okContact({ name: "     " })).toBe(false);
    expect(okContact({ message: "\n\t  " })).toBe(false);
  });

  it("trims before measuring: 2000 characters plus padding still passes", () => {
    expect(okFeedback({ message: `  ${"a".repeat(2000)}  ` })).toBe(true);
  });
});

describe("unicode and emoji lengths", () => {
  // zod .max counts UTF-16 code units, not characters. An emoji such as the
  // grinning face is 2 code units, so 1000 of them fill the 2000 limit and 1001
  // are refused even though that is only 1001 characters to a person.
  it("counts an emoji as 2 units against the limit", () => {
    expect("😀".length).toBe(2);
    expect(okFeedback({ message: "😀".repeat(1000) })).toBe(true);
    expect(okFeedback({ message: "😀".repeat(1001) })).toBe(false);
    expect(okFeedback({ name: "😀".repeat(50) })).toBe(true);
    expect(okFeedback({ name: "😀".repeat(51) })).toBe(false);
  });

  it("counts characters in the basic plane as 1 unit each", () => {
    expect(okFeedback({ message: "क".repeat(2000) })).toBe(true);
    expect(okFeedback({ message: "क".repeat(2001) })).toBe(false);
  });
});

describe("formAgeMs and confirm_ref in the schema", () => {
  it("accepts numbers, including 0, negative and huge", () => {
    for (const v of [0, 999, 1000, 1001, -5, 1e12]) {
      expect(okFeedback({ formAgeMs: v })).toBe(true);
    }
  });

  it("rejects NaN, Infinity and strings, even numeric ones", () => {
    expect(okFeedback({ formAgeMs: Number.NaN })).toBe(false);
    expect(okFeedback({ formAgeMs: Number.POSITIVE_INFINITY })).toBe(false);
    expect(okFeedback({ formAgeMs: "NaN" })).toBe(false);
    expect(okFeedback({ formAgeMs: "500" })).toBe(false);
  });

  it("accepts a confirm_ref of any type, so none gets an error", () => {
    for (const v of [123, true, null, {}, [], ""]) {
      expect(okFeedback({ confirm_ref: v })).toBe(true);
      expect(okContact({ confirm_ref: v })).toBe(true);
    }
  });
});

describe("guardForm timing edges", () => {
  it.each([0, 999, -1, -1e12])("discards formAgeMs %s", async (v) => {
    const { next, res } = await run(feedback({ formAgeMs: v }));
    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(201);
  });

  it.each([1000, 1001, 1e12])("lets formAgeMs %s through", async (v) => {
    const { next } = await run(feedback({ formAgeMs: v }));
    expect(next).toHaveBeenCalledWith();
  });
});

describe("guardForm hidden field edges", () => {
  it.each([123, 0, true, false, null, {}, []])(
    "treats a non-string confirm_ref (%j) as filled and answers with the fake success",
    async (v) => {
      const { next, res, json } = await run(feedback({ confirm_ref: v }));
      expect(next).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(201);
      const sent = json.mock.calls[0]![0];
      expect(sent.success).toBe(true);
      expect(sent.data.confirm_ref).toBeUndefined();
      expect(redis.incr).not.toHaveBeenCalled();
    }
  );

  it("treats a hidden field of only spaces as empty and lets the form through", async () => {
    const { next } = await run(feedback({ confirm_ref: "     " }));
    expect(next).toHaveBeenCalledWith();
  });

  it("does not treat a missing hidden field as filled", async () => {
    const { next } = await run(feedback());
    expect(next).toHaveBeenCalledWith();
  });
});
