// The email that carries a billing document: who it goes to, what it says, the attachment, and that it never throws.
import { describe, it, expect, vi, beforeEach } from "vitest";
import { Prisma } from "../../src/generated/prisma/client.js";

const mocks = vi.hoisted(() => ({
  sendEmail: vi.fn(),
  document: vi.fn(),
  preview: vi.fn(),
  order: vi.fn(),
  session: vi.fn(),
}));

vi.mock("../../src/lib/email.js", () => ({
  sendEmail: mocks.sendEmail,
  emailDomain: () => "example.com",
}));
vi.mock("../../src/lib/prisma.js", () => ({
  prisma: {
    billingDocument: { findUnique: mocks.document },
    paidPreview: { findUnique: mocks.preview },
    order: { findUnique: mocks.order },
    orderSession: { findUnique: mocks.session },
  },
}));
vi.mock("../../src/lib/logger.js", () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn() },
}));
vi.mock("../../src/config/env.js", () => ({
  config: { frontendUrl: "https://shop.example.test" },
}));

import {
  notifyBillingDocument,
  notifyPreviewFeeReceived,
} from "../../src/services/notification.service.js";

const PDF = Buffer.from("%PDF-1.7");
const doc = (changes: Record<string, unknown> = {}) => ({
  docType: "RV",
  serial: "RV-26-27-00001",
  grandTotal: new Prisma.Decimal(49),
  pdfFilename: "RV-26-27-00001_Kiansh_Little Book of Profession_abcd1234.pdf",
  paidPreviewId: "pp1",
  orderId: null,
  orderSessionId: "s1",
  ...changes,
});

beforeEach(() => {
  vi.resetAllMocks();
  mocks.document.mockResolvedValue(doc());
  mocks.preview.mockResolvedValue({
    notificationEmail: "preview@example.test",
  });
  mocks.order.mockResolvedValue(null);
  mocks.session.mockResolvedValue({
    notificationEmail: "parent@example.test",
    childName: "Aarav <b>&",
  });
  mocks.sendEmail.mockResolvedValue({ messageId: "m1" });
});

describe("notifyBillingDocument", () => {
  it("sends the receipt voucher with the file attached, once, saying paid preview", async () => {
    expect(await notifyBillingDocument("d1", PDF)).toEqual({
      sent: true,
      messageId: "m1",
    });
    const mail = mocks.sendEmail.mock.calls[0]![0];
    expect(mail.to).toBe("parent@example.test");
    expect(mail.subject).toBe("Your receipt voucher");
    expect(mail.attachments).toEqual([
      {
        filename:
          "RV-26-27-00001_Kiansh_Little Book of Profession_abcd1234.pdf",
        content: PDF,
      },
    ]);
    // A repeat of the same document cannot make a second mail at the mail service either.
    expect(mail.idempotencyKey).toBe("billing-document-d1");
    expect(mail.html).toContain("paid preview");
    expect(mail.html).toContain("₹49");
    expect(mail.html).toContain("RV-26-27-00001");
    expect(mail.html).not.toMatch(/advance/i);
    // The child's name never reaches the mail as markup.
    expect(mail.html).toContain("Aarav &lt;b&gt;&amp;");
    expect(mail.html).not.toContain("Aarav <b>");
  });

  it("names each kind of document", async () => {
    for (const [docType, subject] of [
      ["INV", "Your tax invoice"],
      ["BOS", "Your bill of supply"],
      ["RFV", "Your refund voucher"],
      ["CN", "Your credit note"],
    ] as const) {
      mocks.document.mockResolvedValue(doc({ docType }));
      mocks.sendEmail.mockClear();
      await notifyBillingDocument("d1", PDF);
      expect(mocks.sendEmail.mock.calls[0]![0].subject).toBe(subject);
    }
  });

  it("goes to the order's address when the document belongs to an order", async () => {
    mocks.document.mockResolvedValue(
      doc({ docType: "BOS", paidPreviewId: null, orderId: "o1" })
    );
    mocks.session.mockResolvedValue({
      notificationEmail: null,
      childName: null,
    });
    mocks.order.mockResolvedValue({ notificationEmail: "order@example.test" });
    await notifyBillingDocument("d1", PDF);
    expect(mocks.sendEmail.mock.calls[0]![0].to).toBe("order@example.test");
  });

  it("says no recipient and sends nothing when there is no address", async () => {
    mocks.session.mockResolvedValue({
      notificationEmail: null,
      childName: null,
    });
    mocks.preview.mockResolvedValue({ notificationEmail: null });
    expect(await notifyBillingDocument("d1", PDF)).toEqual({
      sent: false,
      reason: "no_recipient_email",
    });
    expect(mocks.sendEmail).not.toHaveBeenCalled();
  });

  it("never throws when the mail service fails", async () => {
    mocks.sendEmail.mockRejectedValue(new Error("Resend down"));
    expect(await notifyBillingDocument("d1", PDF)).toEqual({
      sent: false,
      reason: "Resend down",
    });
  });

  it("sends nothing for a document that is not there", async () => {
    mocks.document.mockResolvedValue(null);
    expect(await notifyBillingDocument("d1", PDF)).toMatchObject({
      sent: false,
    });
    expect(mocks.sendEmail).not.toHaveBeenCalled();
  });
});

describe("what the mails say about the days of a paid preview", () => {
  it("the receipt voucher mail gives the valid till date, in India time", async () => {
    mocks.preview.mockResolvedValue({
      notificationEmail: "preview@example.test",
      // 23:59:59 India time on 20 January 2027.
      expiresAt: new Date("2027-01-20T18:29:59.999Z"),
      validDays: 30,
    });
    await notifyBillingDocument("d1", PDF);
    const html = mocks.sendEmail.mock.calls[0]![0].html;
    expect(html).toContain("The paid preview offer is valid until");
    expect(html).toContain("<strong>20/01/2027</strong>");
    expect(html).not.toMatch(/advance|deposit/i);
  });

  it("the tax invoice mail gives the days that purchase had and says GST is included", async () => {
    mocks.document.mockResolvedValue(doc({ docType: "INV" }));
    mocks.preview.mockResolvedValue({
      notificationEmail: "preview@example.test",
      expiresAt: new Date("2027-01-20T18:29:59.999Z"),
      validDays: 45,
    });
    await notifyBillingDocument("d1", PDF);
    const html = mocks.sendEmail.mock.calls[0]![0].html;
    expect(html).toContain("not bought within 45 days");
    expect(html).toContain("GST included");
    // A purchase made before the days were saved uses the usual 30.
    mocks.sendEmail.mockClear();
    mocks.preview.mockResolvedValue({
      notificationEmail: "preview@example.test",
      expiresAt: null,
      validDays: null,
    });
    await notifyBillingDocument("d1", PDF);
    expect(mocks.sendEmail.mock.calls[0]![0].html).toContain("within 30 days");
  });

  it("the other documents say nothing about days", async () => {
    mocks.document.mockResolvedValue(doc({ docType: "BOS" }));
    await notifyBillingDocument("d1", PDF);
    expect(mocks.sendEmail.mock.calls[0]![0].html).not.toMatch(/valid until|within \d+ days/);
  });
});

describe("the fee received mail", () => {
  const row = (changes: Record<string, unknown> = {}) => ({
    fee: new Prisma.Decimal(49),
    softcoverAdjustment: new Prisma.Decimal(49),
    hardcoverAdjustment: new Prisma.Decimal(150),
    pageIds: ["p1", "p2"],
    expiresAt: new Date("2027-01-20T18:29:59.999Z"),
    receiptDocumentId: "rv1",
    notificationEmail: "preview@example.test",
    orderSession: {
      id: "s1",
      notificationEmail: "parent@example.test",
      childName: "Aarav",
    },
    ...changes,
  });

  it("mentions the receipt voucher that comes with the PDF and the valid till date when one was made", async () => {
    mocks.preview.mockResolvedValue(row());
    await notifyPreviewFeeReceived("pp1");
    const html = mocks.sendEmail.mock.calls[0]![0].html;
    expect(html).toContain("receipt voucher");
    expect(html).toContain("separate email, with the PDF attached");
    expect(html).toContain("valid until <strong>20/01/2027</strong>");
    expect(html).not.toMatch(/booking|deposit/i);
  });

  it("is the same as before when no receipt voucher was made (the new billing was off)", async () => {
    mocks.preview.mockResolvedValue(row({ receiptDocumentId: null }));
    await notifyPreviewFeeReceived("pp1");
    const html = mocks.sendEmail.mock.calls[0]![0].html;
    expect(html).not.toContain("receipt voucher");
    expect(html).toContain("This is valid until <strong>20/01/2027</strong>");
  });
});
