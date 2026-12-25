// Issuing, drawing, storing and emailing a billing document (no database, no network).
import { describe, it, expect, vi, beforeEach } from "vitest";
import { createHash } from "node:crypto";

const db = vi.hoisted(() => ({
  billingDocument: {
    findUnique: vi.fn(),
    findFirst: vi.fn(),
    findMany: vi.fn(),
    updateMany: vi.fn(),
    create: vi.fn(),
  },
}));
const mocks = vi.hoisted(() => ({
  issueSerial: vi.fn(),
  render: vi.fn(),
  upload: vi.fn(),
  download: vi.fn(),
  notify: vi.fn(),
}));

vi.mock("../../src/lib/prisma.js", () => ({ prisma: db }));
vi.mock("../../src/lib/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock("../../src/lib/r2.js", () => ({
  uploadFile: mocks.upload,
  downloadFileToBuffer: mocks.download,
}));
vi.mock("../../src/services/billing/issueSerial.js", () => ({
  issueSerial: mocks.issueSerial,
}));
vi.mock("../../src/services/billing/pdf/renderBillingPdf.js", () => ({
  renderBillingPdf: mocks.render,
}));
vi.mock("../../src/services/notification.service.js", () => ({
  notifyBillingDocument: mocks.notify,
}));
vi.mock("../../src/services/billing/razorpayFee.service.js", () => ({
  recordRazorpayFee: vi.fn(async () => false),
}));

import type { BillingPdfInput } from "../../src/services/billing/billingTypes.js";
import {
  claimedAtOf,
  emailDocument,
  finishBillingDocument,
  issueDocumentInTx,
  pdfKeyOf,
  renderAndStoreDocument,
  sessionStringOf,
  settleBillingDocuments,
  thawInput,
  type IssueDocumentParams,
} from "../../src/services/billing/billingDocument.service.js";

const tx = db as never;
const PAID_AT = new Date("2026-12-29T10:00:00Z");
const BYTES = Buffer.from("%PDF-1.7 test");
const SHA = createHash("sha256").update(BYTES).digest("hex");

const params: IssueDocumentParams = {
  docType: "RV",
  issueDate: PAID_AT,
  links: {
    paidPreviewId: "pp1",
    orderSessionId: "s1",
    razorpayPaymentId: "pay_1",
  },
  amounts: { basePrice: "49.00", grandTotal: "49.00" },
  pdf: {
    customer: {
      name: "Kiansh Sharma",
      addressLines: [],
      stateName: "Karnataka",
      stateCode: "29",
      contact: "9876543210",
    },
    placeOfSupply: { stateName: "Karnataka", stateCode: "29" },
    description: "Kiansh",
    hsnOrSac: "4903",
    quantity: 1,
    amount: "49.00",
    grandTotal: "49.00",
    offerValidTill: new Date("2027-01-28T18:29:59.999Z"),
    paymentRef: "pay_1",
  },
  file: {
    childName: "Kiansh",
    bookTitles: ["Little Book of Profession"],
    sessionString: "abcd1234",
  },
};

const stored = {
  id: "d1",
  docType: "RV",
  serial: "RV-26-27-00001",
  financialYear: 2026,
  pdfKey: null as string | null,
  pdfSha256: null as string | null,
  emailedAt: null as Date | null,
  pdfInput: JSON.parse(
    JSON.stringify({
      docType: "RV",
      serial: "RV-26-27-00001",
      issueDate: PAID_AT,
      offerValidTill: new Date("2027-01-28T18:29:59.999Z"),
    })
  ),
};

beforeEach(() => {
  vi.resetAllMocks();
  db.billingDocument.updateMany.mockResolvedValue({ count: 1 });
});

describe("issueDocumentInTx", () => {
  it("takes a serial, freezes what the PDF prints and fills every column", async () => {
    db.billingDocument.findFirst.mockResolvedValue(null);
    mocks.issueSerial.mockResolvedValue({
      series: "RV",
      financialYear: 2026,
      seq: 1,
      serial: "RV-26-27-00001",
      issueDateIst: new Date("2026-12-29T00:00:00Z"),
    });
    db.billingDocument.create.mockImplementation(async ({ data }) => ({
      id: "d1",
      ...data,
    }));

    const out = await issueDocumentInTx(tx, params);

    expect(out.created).toBe(true);
    expect(mocks.issueSerial).toHaveBeenCalledWith(tx, "RV", PAID_AT);
    const data = db.billingDocument.create.mock.calls[0]![0].data;
    expect(data).toMatchObject({
      docType: "RV",
      serial: "RV-26-27-00001",
      financialYear: 2026,
      seq: 1,
      issueDate: PAID_AT,
      paidPreviewId: "pp1",
      orderSessionId: "s1",
      razorpayPaymentId: "pay_1",
      customerName: "Kiansh Sharma",
      stateName: "Karnataka",
      stateCode: "29",
      hsnSac: "4903",
      basePrice: "49.00",
      grandTotal: "49.00",
      discount: "0.00",
      cgst: "0.00",
      roundOff: "0.00",
      // No cover type for a voucher; spaces inside the book name stay.
      pdfFilename:
        "RV-26-27-00001_Kiansh_Little Book of Profession_abcd1234.pdf",
    });
    // What is frozen reads back as the same input, with real dates.
    const back = thawInput(data.pdfInput);
    expect(back).toMatchObject({
      docType: "RV",
      serial: "RV-26-27-00001",
      description: "Kiansh",
    });
    expect(back.issueDate).toEqual(PAID_AT);
    expect(back.offerValidTill).toEqual(params.pdf.offerValidTill);
  });

  it("returns the document that already exists and takes no serial", async () => {
    const existing = { id: "d0", serial: "RV-26-27-00007" };
    db.billingDocument.findFirst.mockResolvedValue(existing);

    const out = await issueDocumentInTx(tx, params);

    expect(out).toEqual({ document: existing, created: false });
    expect(mocks.issueSerial).not.toHaveBeenCalled();
    expect(db.billingDocument.create).not.toHaveBeenCalled();
    // It looks the document up by every key it was given, within this document type.
    expect(db.billingDocument.findFirst.mock.calls[0]![0].where).toEqual({
      docType: "RV",
      OR: [{ paidPreviewId: "pp1" }, { razorpayPaymentId: "pay_1" }],
    });
  });

  it("refuses a document that is tied to nothing, so it could be issued twice", async () => {
    await expect(
      issueDocumentInTx(tx, { ...params, links: { orderSessionId: "s1" } })
    ).rejects.toThrow(RangeError);
    expect(mocks.issueSerial).not.toHaveBeenCalled();
  });
});

describe("file keys", () => {
  it("builds the key from the financial year, type and serial only", () => {
    expect(pdfKeyOf(stored as never)).toBe(
      "billing/26-27/RV/RV-26-27-00001.pdf"
    );
  });
  it("uses the first eight characters of the session as the session string", () => {
    expect(sessionStringOf("0123456789abcdef")).toBe("01234567");
  });
});

/** The answer to the read that checks the claim is still held: the claim this call wrote, no checksum yet. */
const claimStillHeld = async () => ({
  pdfKey: db.billingDocument.updateMany.mock.calls
    .map((c) => c[0].data.pdfKey as string | undefined)
    .find((key) => key?.includes("#claimed:")),
  pdfSha256: null,
});

describe("renderAndStoreDocument", () => {
  it("draws from the frozen row, uploads once and writes the checksum last", async () => {
    db.billingDocument.findUnique
      .mockResolvedValueOnce(stored)
      .mockImplementationOnce(claimStillHeld);
    mocks.render.mockResolvedValue(new Uint8Array(BYTES));

    expect(await renderAndStoreDocument("d1")).toBe("stored");

    const input = mocks.render.mock.calls[0]![0] as BillingPdfInput;
    expect(input.issueDate).toEqual(PAID_AT);
    expect(mocks.upload).toHaveBeenCalledTimes(1);
    expect(mocks.upload.mock.calls[0]!.slice(0, 2)).toEqual([
      "private",
      "billing/26-27/RV/RV-26-27-00001.pdf",
    ]);
    const calls = db.billingDocument.updateMany.mock.calls.map((c) => c[0]);
    // The claim carries the time it was made, and the finished row holds the plain key.
    const claimed = calls[0]!.data.pdfKey as string;
    expect(claimed).toMatch(
      /^billing\/26-27\/RV\/RV-26-27-00001\.pdf#claimed:\d+$/
    );
    expect(calls[0]).toEqual({
      where: { id: "d1", pdfKey: null, pdfSha256: null },
      data: { pdfKey: claimed },
    });
    expect(calls[1]).toEqual({
      where: { id: "d1", pdfKey: claimed, pdfSha256: null },
      data: { pdfKey: "billing/26-27/RV/RV-26-27-00001.pdf", pdfSha256: SHA },
    });
  });

  it("never draws a stored document again", async () => {
    db.billingDocument.findUnique.mockResolvedValue({
      ...stored,
      pdfKey: "k",
      pdfSha256: SHA,
    });
    expect(await renderAndStoreDocument("d1")).toBe("already_stored");
    expect(mocks.render).not.toHaveBeenCalled();
    expect(mocks.upload).not.toHaveBeenCalled();
  });

  it("leaves a document another caller is already drawing", async () => {
    db.billingDocument.findUnique.mockResolvedValue(stored);
    db.billingDocument.updateMany.mockResolvedValue({ count: 0 });
    expect(await renderAndStoreDocument("d1")).toBe("busy");
    expect(mocks.render).not.toHaveBeenCalled();
  });

  it("uploads nothing when the claim was given back and taken by another meanwhile", async () => {
    db.billingDocument.findUnique
      .mockResolvedValueOnce(stored)
      .mockResolvedValueOnce({
        pdfKey: "billing/26-27/RV/RV-26-27-00001.pdf#claimed:1",
        pdfSha256: null,
      });
    mocks.render.mockResolvedValue(new Uint8Array(BYTES));

    expect(await renderAndStoreDocument("d1")).toBe("busy");

    expect(mocks.upload).not.toHaveBeenCalled();
    // Only the claim write was made: nothing is given back that is not this call's own.
    expect(db.billingDocument.updateMany).toHaveBeenCalledTimes(1);
  });

  it("uploads nothing when the row was finished by another holder meanwhile", async () => {
    db.billingDocument.findUnique
      .mockResolvedValueOnce(stored)
      .mockResolvedValueOnce({ pdfKey: "billing/26-27/RV/RV-26-27-00001.pdf", pdfSha256: SHA });
    mocks.render.mockResolvedValue(new Uint8Array(BYTES));

    expect(await renderAndStoreDocument("d1")).toBe("busy");
    expect(mocks.upload).not.toHaveBeenCalled();
  });

  it("uploads nothing when its own claim has grown old enough for the sweep to take it", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-12-30T10:00:00Z"));
      db.billingDocument.findUnique
        .mockResolvedValueOnce(stored)
        .mockImplementationOnce(claimStillHeld);
      // The drawing takes longer than half of the time after which a claim is taken as lost.
      mocks.render.mockImplementation(async () => {
        vi.setSystemTime(new Date("2026-12-30T10:09:00Z"));
        return new Uint8Array(BYTES);
      });

      expect(await renderAndStoreDocument("d1")).toBe("busy");
      expect(mocks.upload).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("gives the claim back when the upload fails, so the sweep can try again", async () => {
    db.billingDocument.findUnique
      .mockResolvedValueOnce(stored)
      .mockImplementationOnce(claimStillHeld);
    mocks.render.mockResolvedValue(new Uint8Array(BYTES));
    mocks.upload.mockRejectedValue(new Error("R2 down"));

    expect(await renderAndStoreDocument("d1")).toBe("failed");

    // Only its own claim is given back.
    const claimed = db.billingDocument.updateMany.mock.calls[0]![0].data.pdfKey;
    const last = db.billingDocument.updateMany.mock.calls.at(-1)![0];
    expect(last).toEqual({
      where: { id: "d1", pdfKey: claimed, pdfSha256: null },
      data: { pdfKey: null },
    });
  });

  it("fails without drawing when the row has no frozen content", async () => {
    db.billingDocument.findUnique.mockResolvedValue({
      ...stored,
      pdfInput: null,
    });
    expect(await renderAndStoreDocument("d1")).toBe("failed");
    expect(mocks.render).not.toHaveBeenCalled();
  });
});

describe("emailDocument", () => {
  const ready = { ...stored, pdfKey: "k", pdfSha256: SHA };

  it("sends the stored file once after claiming the send", async () => {
    db.billingDocument.findUnique.mockResolvedValue(ready);
    mocks.download.mockResolvedValue(BYTES);
    mocks.notify.mockResolvedValue({ sent: true });

    expect(await emailDocument("d1")).toBe(true);

    expect(db.billingDocument.updateMany.mock.calls[0]![0].where).toEqual({
      id: "d1",
      emailedAt: null,
    });
    expect(mocks.notify).toHaveBeenCalledWith("d1", BYTES);
  });

  it("does nothing for a file not stored yet or already sent", async () => {
    db.billingDocument.findUnique.mockResolvedValueOnce({
      ...ready,
      pdfSha256: null,
    });
    expect(await emailDocument("d1")).toBe(false);
    db.billingDocument.findUnique.mockResolvedValueOnce({
      ...ready,
      emailedAt: new Date(),
    });
    expect(await emailDocument("d1")).toBe(false);
    expect(mocks.notify).not.toHaveBeenCalled();
  });

  it("sends nothing when two callers race and loses the claim", async () => {
    db.billingDocument.findUnique.mockResolvedValue(ready);
    db.billingDocument.updateMany.mockResolvedValue({ count: 0 });
    expect(await emailDocument("d1")).toBe(false);
    expect(mocks.notify).not.toHaveBeenCalled();
  });

  it("gives the claim back when the mail is not sent", async () => {
    db.billingDocument.findUnique.mockResolvedValue(ready);
    mocks.download.mockResolvedValue(BYTES);
    mocks.notify.mockResolvedValue({ sent: false, reason: "send_failed" });

    expect(await emailDocument("d1")).toBe(false);

    expect(db.billingDocument.updateMany.mock.calls.at(-1)![0]).toEqual({
      where: { id: "d1" },
      data: { emailedAt: null },
    });
  });

  it("keeps the claim when there is nobody to send to, so it is not tried again every tick", async () => {
    db.billingDocument.findUnique.mockResolvedValue(ready);
    mocks.download.mockResolvedValue(BYTES);
    mocks.notify.mockResolvedValue({
      sent: false,
      reason: "no_recipient_email",
    });

    expect(await emailDocument("d1")).toBe(false);

    // Only the claim itself was written: nothing gave it back.
    expect(db.billingDocument.updateMany).toHaveBeenCalledTimes(1);
    expect(db.billingDocument.updateMany.mock.calls[0]![0].data).toHaveProperty(
      "emailedAt"
    );
    expect(
      db.billingDocument.updateMany.mock.calls[0]![0].data.emailedAt
    ).toBeInstanceOf(Date);
  });

  it("never sends a file that does not match its checksum", async () => {
    db.billingDocument.findUnique.mockResolvedValue(ready);
    mocks.download.mockResolvedValue(Buffer.from("something else"));
    expect(await emailDocument("d1")).toBe(false);
    expect(mocks.notify).not.toHaveBeenCalled();
  });
});

describe("finishBillingDocument", () => {
  it("never throws, even when the database does", async () => {
    db.billingDocument.findUnique.mockRejectedValue(new Error("db down"));
    await expect(finishBillingDocument("d1")).resolves.toBeUndefined();
  });
});

describe("settleBillingDocuments", () => {
  const NOW = new Date("2026-12-30T10:00:00Z");
  const minutesBefore = (m: number) => NOW.getTime() - m * 60_000;

  it("gives back stale claims, draws unstored documents and emails unsent ones", async () => {
    db.billingDocument.findMany
      .mockResolvedValueOnce([]) // claims
      .mockResolvedValueOnce([{ id: "a" }])
      .mockResolvedValueOnce([{ id: "b" }]);
    db.billingDocument.findUnique
      .mockResolvedValueOnce(stored) // a, to draw
      .mockImplementationOnce(claimStillHeld) // a, the claim is still held
      .mockResolvedValueOnce({
        ...stored,
        id: "b",
        pdfKey: "k",
        pdfSha256: SHA,
      }); // b, to send
    mocks.render.mockResolvedValue(new Uint8Array(BYTES));
    mocks.download.mockResolvedValue(BYTES);
    mocks.notify.mockResolvedValue({ sent: true });

    expect(await settleBillingDocuments(NOW)).toBe(2);

    // Documents stored but never mailed are picked up by what they are, not by a claim or a grace time: a file
    // is there, no mail time, still issued, and young enough to be worth mailing.
    const unsent = db.billingDocument.findMany.mock.calls[2]![0].where;
    expect(unsent).toMatchObject({
      pdfSha256: { not: null },
      emailedAt: null,
      status: "ISSUED",
    });
    expect(unsent.createdAt.gt.getTime()).toBeLessThan(NOW.getTime());
    expect(unsent).not.toHaveProperty("pdfKey");
    // A new document is left alone for a short while so the sweep does not race the draw right after the issue.
    const grace = db.billingDocument.findMany.mock.calls[1]![0].where;
    expect(grace.pdfKey).toBeNull();
    expect(grace.createdAt.lt.getTime()).toBeLessThan(NOW.getTime());
  });

  it("looks at the oldest claims first, and at nothing but the given documents when it is told which", async () => {
    db.billingDocument.findMany.mockResolvedValue([]);

    await settleBillingDocuments(NOW);
    expect(db.billingDocument.findMany.mock.calls[0]![0].orderBy).toEqual({
      createdAt: "asc",
    });
    for (const call of db.billingDocument.findMany.mock.calls) {
      expect(call[0].where).not.toHaveProperty("id");
    }

    db.billingDocument.findMany.mockClear();
    await settleBillingDocuments(NOW, ["a", "b"]);
    expect(db.billingDocument.findMany).toHaveBeenCalledTimes(3);
    for (const call of db.billingDocument.findMany.mock.calls) {
      expect(call[0].where.id).toEqual({ in: ["a", "b"] });
    }
  });

  it("measures a lost claim from when it was made, not from when the document was made", async () => {
    const old = new Date(minutesBefore(60 * 24)); // the document is a day old
    db.billingDocument.findMany
      .mockResolvedValueOnce([
        // claimed 2 minutes ago: a live draw, left alone although the document is a day old
        { id: "live", pdfKey: `k#claimed:${minutesBefore(2)}`, createdAt: old },
        // claimed 40 minutes ago: lost
        { id: "lost", pdfKey: `k#claimed:${minutesBefore(40)}`, createdAt: old },
      ])
      .mockResolvedValue([]);

    await settleBillingDocuments(NOW);

    const resets = db.billingDocument.updateMany.mock.calls.map((c) => c[0]);
    expect(resets).toEqual([
      {
        where: {
          id: "lost",
          pdfKey: `k#claimed:${minutesBefore(40)}`,
          pdfSha256: null,
        },
        data: { pdfKey: null },
      },
    ]);
  });
});

describe("claimedAtOf", () => {
  const createdAt = new Date("2026-12-01T00:00:00Z");
  it("reads the time inside the claim, and falls back to the document's age for a plain key", () => {
    expect(
      claimedAtOf({ pdfKey: "billing/x.pdf#claimed:1790000000000", createdAt })
    ).toEqual(new Date(1790000000000));
    expect(claimedAtOf({ pdfKey: "billing/x.pdf", createdAt })).toEqual(
      createdAt
    );
    expect(claimedAtOf({ pdfKey: null, createdAt })).toEqual(createdAt);
  });
});
