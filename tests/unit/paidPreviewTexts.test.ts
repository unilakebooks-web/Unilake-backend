// The admin settings checks, the invoice party lines and the paid preview emails.
import { describe, it, expect, vi } from "vitest";
import { Prisma } from "../../src/generated/prisma/client.js";

vi.mock("../../src/lib/prisma.js", () => ({ prisma: {} }));
vi.mock("../../src/lib/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock("../../src/config/env.js", () => ({
  config: { frontendUrl: "https://shop.example.test" },
}));
vi.mock("../../src/lib/email.js", () => ({
  sendEmail: vi.fn(),
  emailDomain: () => "example.test",
}));
vi.mock("../../src/lib/redis.js", () => ({ redisClient: {} }));

import {
  ALLOWED_PLACEHOLDERS,
  paidPreviewSettingsSchema,
} from "../../src/validators/paidPreview.schema.js";
import {
  DEFAULT_PAID_PREVIEW_SETTINGS,
  previewReminderDays,
} from "../../src/config/paidPreview.js";
import { LAPSED_FEE_SAC_CODE } from "../../src/config/billing.js";
import { SELLER_GSTIN } from "../../src/config/seller.js";
import { previewPlaceOfSupply } from "../../src/services/billOfSupply.service.js";
import {
  renderPreviewInvoiceEmail,
  renderPreviewReminderEmail,
} from "../../src/services/notification.service.js";
import { fillPlaceholders } from "../../src/utils/paidPreview.js";

const D = (n: number) => new Prisma.Decimal(n);
const base = {
  enabled: true,
  fee: "49",
  softcoverAdjustment: 49,
  hardcoverAdjustment: 150,
  previewPercent: 75,
  heading: "See more",
  description: "Pay ₹{price} to see {percent}%.",
  buttonLabel: "See more",
  termsText: "Within {days} days ₹{softcoverOff} or ₹{hardcoverOff} comes off.",
};
const check = (over: Record<string, unknown>) => {
  const result = paidPreviewSettingsSchema.safeParse({ ...base, ...over });
  return result.success
    ? { ok: true as const, data: result.data }
    : { ok: false as const, message: result.error.issues[0]!.message };
};

describe("admin settings", () => {
  it("accepts a lowercase GSTIN and stores it in capitals", () => {
    const result = check({ gstin: " 09ayypg0946p1zg " });
    expect(result.ok && result.data.gstin).toBe("09AYYPG0946P1ZG");
  });

  it("refuses a GSTIN that does not follow the pattern", () => {
    for (const gstin of ["123", "ABCDE1234F1Z5XY", "09AYYPG0946P1XG", "AAAAAAAAAAAAAAA"]) {
      const result = check({ gstin });
      expect(result.ok).toBe(false);
    }
    expect(check({ gstin: SELLER_GSTIN }).ok).toBe(true);
    expect(check({ gstin: "" }).ok).toBe(true);
  });

  it("starts from texts and tax values that pass every check", () => {
    expect(check({ ...DEFAULT_PAID_PREVIEW_SETTINGS, fee: "49", enabled: true }).ok).toBe(true);
  });

  it("gives a readable message for a bad GST rate", () => {
    for (const rate of ["-5", "abc", 101, "18%"]) {
      expect(check({ gstRatePercent: rate })).toEqual({
        ok: false,
        message: "GST rate must be between 0 and 100",
      });
    }
    const ok = check({ gstRatePercent: "18" });
    expect(ok.ok && ok.data.gstRatePercent).toBe(18);
    expect(check({ gstRatePercent: "" }).ok).toBe(true);
  });

  it("rejects unknown placeholders and lists the allowed ones", () => {
    const result = check({ description: "Pay {cost} or {price} and {Price}" });
    expect(result.ok).toBe(false);
    const message = !result.ok ? result.message : "";
    expect(message).toContain("{cost}");
    expect(message).toContain("{Price}");
    for (const name of ALLOWED_PLACEHOLDERS) expect(message).toContain(`{${name}}`);
    // Every allowed one is filled by the real fill function.
    const filled = fillPlaceholders(
      ALLOWED_PLACEHOLDERS.map((n) => `{${n}}`).join(" "),
      {
        fee: D(49),
        softcoverAdjustment: D(49),
        hardcoverAdjustment: D(150),
        previewPercent: 75,
        days: 30,
      }
    );
    expect(filled).not.toContain("{");
  });

  it("rejects HTML tags in the heading and the texts", () => {
    for (const field of ["heading", "description", "buttonLabel", "termsText"]) {
      const result = check({ [field]: "Hello <b>there</b>" });
      expect(result.ok).toBe(false);
      expect(!result.ok && result.message).toContain("plain text");
    }
    expect(check({ heading: "Fee < 50 and > 10" }).ok).toBe(true);
  });
});

describe("the invoice party lines", () => {
  it("says plainly when the state is not given", () => {
    expect(previewPlaceOfSupply(null)).toBe("Place of Supply: not given (treated as Uttar Pradesh)");
    expect(previewPlaceOfSupply("  ")).toBe("Place of Supply: not given (treated as Uttar Pradesh)");
    expect(previewPlaceOfSupply(" Kerala ")).toBe("Place of Supply: Kerala");
  });
});

describe("paid preview emails", () => {
  const args = {
    sessionId: "s1",
    childName: "Aarav",
    keptUntil: new Date("2027-01-20T10:00:00Z"),
    stopUrl: "https://shop.example.test/stop",
    fee: D(49),
    softcoverOff: D(49),
    hardcoverOff: D(150),
  };

  it("gives each reminder its own subject, the amount, what comes off and the days left", () => {
    const mails = [1, 7, 25].map((day) => renderPreviewReminderEmail({ ...args, day }));
    expect(new Set(mails.map((m) => m.subject)).size).toBe(3);
    expect(mails.map((m) => m.subject)).toEqual([
      "Aarav's book: your ₹49 preview fee comes off the price",
      "23 days left to use your ₹49 preview fee",
      "Only 5 days left to use your ₹49 preview fee",
    ]);
    for (const [index, mail] of mails.entries()) {
      expect(mail.html).toContain("₹49 off the softcover");
      expect(mail.html).toContain("₹150 off the hardcover");
      expect(mail.html).toContain([29, 23, 5][index] + " days left");
    }
    expect(mails[2]!.html).toContain("last reminder");
    expect(mails[0]!.html).not.toEqual(mails[1]!.html);
  });

  it("says it is the tax invoice, the amount and why", () => {
    const mail = renderPreviewInvoiceEmail({
      childName: "Aarav",
      invoiceNumber: "PRV-26-00001",
      fee: D(49),
      taxed: true,
    });
    expect(mail.subject).toBe("Your tax invoice for the preview fee");
    expect(mail.html).toContain("tax invoice for the preview fee of");
    expect(mail.html).toContain("₹49");
    expect(mail.html).toContain("not bought within 30 days");
    const receipt = renderPreviewInvoiceEmail({
      childName: null,
      invoiceNumber: "PRV-26-00002",
      fee: D(49),
      taxed: false,
    });
    expect(receipt.subject).toBe("Your receipt for the preview fee");
    expect(receipt.html).toContain("receipt for the preview fee");
  });

  it("works the reminder days from the days of the purchase", () => {
    expect(previewReminderDays(30)).toEqual([1, 7, 25]);
    expect(previewReminderDays(45)).toEqual([1, 7, 40]);
    expect(previewReminderDays(90)).toEqual([1, 7, 85]);
    expect(previewReminderDays(10)).toEqual([1, 5]);
    expect(previewReminderDays(7)).toEqual([1, 2]);
    expect(previewReminderDays(6)).toEqual([1]);
    expect(previewReminderDays(1)).toEqual([1]);
    for (let days = 1; days <= 90; days++) {
      const list = previewReminderDays(days);
      expect(list[0]).toBe(1);
      expect([...list].sort((a, b) => a - b)).toEqual(list);
      expect(new Set(list).size).toBe(list.length);
      // Every reminder falls before the credit ends, or is the one on day 1 of a very short offer.
      for (const d of list) expect(d === 1 || d < days).toBe(true);
    }
  });

  it("counts the days left and finds the last reminder from the days of the purchase", () => {
    const mails = [1, 7, 40].map((day) =>
      renderPreviewReminderEmail({ ...args, day, validDays: 45 })
    );
    expect(mails.map((m) => m.subject)).toEqual([
      "Aarav's book: your ₹49 preview fee comes off the price",
      "38 days left to use your ₹49 preview fee",
      "Only 5 days left to use your ₹49 preview fee",
    ]);
    expect(mails[0]!.html).toContain("44 days left");
    expect(mails[2]!.html).toContain("last reminder");
    // Day 7 of a 45 day offer is not the last one, and day 25 of a 30 day offer still is.
    expect(mails[1]!.html).not.toContain("last reminder");
    expect(
      renderPreviewReminderEmail({ ...args, day: 25 }).html
    ).toContain("last reminder");
  });

  it("names the days of the purchase in the lapsed invoice email", () => {
    const mail = renderPreviewInvoiceEmail({
      childName: "Aarav",
      invoiceNumber: "PRV-26-00003",
      fee: D(49),
      taxed: true,
      validDays: 45,
    });
    expect(mail.html).toContain("not bought within 45 days");
    expect(mail.html).not.toContain("30 days");
  });

  it("starts from the fixed invoice code and a text that says paid preview, not booking", () => {
    const d = DEFAULT_PAID_PREVIEW_SETTINGS;
    expect(d.sacCode).toBe(LAPSED_FEE_SAC_CODE);
    expect(d.sacCode).toBe("998391");
    expect(d.termsText).toContain("paid preview");
    expect(d.termsText).toContain("tax invoice");
    expect(d.termsText).toContain("GST included");
    expect(d.termsText).not.toMatch(/booking|deposit/i);
    // Every placeholder in it is one the settings form accepts.
    const used = [...d.termsText.matchAll(/\{(\w+)\}/g)].map((m) => m[1]);
    for (const name of used) expect(ALLOWED_PLACEHOLDERS).toContain(name);
    expect(paidPreviewSettingsSchema.safeParse({ ...base, termsText: d.termsText }).success).toBe(true);
  });

  it("uses the rupee sign in the starting wording", () => {
    const d = DEFAULT_PAID_PREVIEW_SETTINGS;
    for (const text of [d.description, d.buttonLabel, d.termsText]) {
      expect(text).not.toContain("Rs ");
      expect(text).toContain("₹{");
    }
  });
});

describe("a row deleted while its job ran", () => {
  it("is told apart from other database errors", async () => {
    const { isRecordGone } = await import("../../src/utils/prismaErrors.js");
    expect(isRecordGone({ code: "P2025" })).toBe(true);
    expect(isRecordGone({ code: "P2002" })).toBe(false);
    expect(isRecordGone(new Error("boom"))).toBe(false);
    expect(isRecordGone(null)).toBe(false);
  });
});
