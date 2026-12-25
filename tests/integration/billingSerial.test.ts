// Serial numbers and the billing document guard against a real Postgres: 50 documents issued at the same
// moment get 50 different consecutive numbers (no duplicate, no gap), a rolled-back document takes no number,
// and a tax document can never be deleted or have its amounts changed. They run against the Neon TEST branch
// only: the setup import below refuses any other database.
//
// The rows are made in financial year 2099 so they can never meet a real document, and every statement that
// touches billing_documents runs in a transaction that is rolled back (the table does not allow deletes).
import "../setup/env.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { prisma } from "../../src/lib/prisma.js";
import { Prisma } from "../../src/generated/prisma/client.js";
import { issueSerial } from "../../src/services/billing/issueSerial.js";

const FY = 2099;
const AT = new Date("2099-06-15T10:00:00+05:30");
const ROLLBACK = new Error("rollback on purpose");

async function clearCounters() {
  await prisma.documentCounter.deleteMany({ where: { financialYear: FY } });
}

beforeAll(clearCounters);
afterAll(async () => {
  await clearCounters();
  await prisma.$disconnect();
});

describe("issueSerial under concurrency", () => {
  it("50 documents at once get 50 different numbers, 1 to 50, with no gap", async () => {
    const issued = await Promise.all(
      Array.from({ length: 50 }, () =>
        prisma.$transaction((tx) => issueSerial(tx, "BOS", AT), {
          maxWait: 60000,
          timeout: 120000,
        })
      )
    );
    const seqs = issued.map((i) => i.seq).sort((a, b) => a - b);
    expect(seqs).toEqual(Array.from({ length: 50 }, (_, i) => i + 1));
    expect(new Set(issued.map((i) => i.serial)).size).toBe(50);
    expect(issued.every((i) => /^BOS-99-00-\d{5}$/.test(i.serial))).toBe(true);

    const row = await prisma.documentCounter.findUniqueOrThrow({
      where: { series_financialYear: { series: "BOS", financialYear: FY } },
    });
    expect(row.lastSeq).toBe(50);
  });

  it("each series counts on its own", async () => {
    const [rv, inv, rfv, cn] = await Promise.all(
      (["RV", "INV", "RFV", "CN"] as const).map((s) =>
        prisma.$transaction((tx) => issueSerial(tx, s, AT))
      )
    );
    expect([rv!.seq, inv!.seq, rfv!.seq, cn!.seq]).toEqual([1, 1, 1, 1]);
  });

  it("a rolled-back document takes no number", async () => {
    await expect(
      prisma.$transaction(async (tx) => {
        const a = await issueSerial(tx, "RV", AT);
        expect(a.seq).toBe(2);
        throw ROLLBACK;
      })
    ).rejects.toBe(ROLLBACK);

    const next = await prisma.$transaction((tx) => issueSerial(tx, "RV", AT));
    expect(next.seq).toBe(2);
  });

  it("a new financial year starts again at 1", async () => {
    const first = await prisma.$transaction((tx) =>
      issueSerial(tx, "BOS", new Date("2100-04-01T00:15:00+05:30"))
    );
    expect(first.financialYear).toBe(2100);
    expect(first.serial).toBe("BOS-00-01-00001");
    await prisma.documentCounter.deleteMany({ where: { financialYear: 2100 } });
  });
});

const doc = (serial: string): Prisma.BillingDocumentUncheckedCreateInput => ({
  docType: "RV",
  serial,
  financialYear: FY,
  seq: 90001,
  issueDate: AT,
  issueDateIst: new Date("2099-06-15T00:00:00.000Z"),
  customerName: "Guard Test",
  contact: "9999999999",
  stateName: "Uttar Pradesh",
  stateCode: "09",
  hsnSac: "4903",
  basePrice: new Prisma.Decimal("49.00"),
  grandTotal: new Prisma.Decimal("49.00"),
});

describe("billing_documents guard", () => {
  it("refuses a delete", async () => {
    await expect(
      prisma.$transaction(async (tx) => {
        const row = await tx.billingDocument.create({
          data: doc("RV-99-00-90001"),
        });
        await tx.billingDocument.delete({ where: { id: row.id } });
      })
    ).rejects.toThrow(/can never be deleted/);
  });

  it("refuses a change to the serial or an amount", async () => {
    await expect(
      prisma.$transaction(async (tx) => {
        const row = await tx.billingDocument.create({
          data: doc("RV-99-00-90002"),
        });
        await tx.billingDocument.update({
          where: { id: row.id },
          data: { grandTotal: new Prisma.Decimal("50.00") },
        });
      })
    ).rejects.toThrow(/cannot be changed/);

    await expect(
      prisma.$transaction(async (tx) => {
        const row = await tx.billingDocument.create({
          data: doc("RV-99-00-90003"),
        });
        await tx.billingDocument.update({
          where: { id: row.id },
          data: { serial: "RV-99-00-90004" },
        });
      })
    ).rejects.toThrow(/cannot be changed/);
  });

  it("allows cancelling and storing the PDF details and the email time", async () => {
    await expect(
      prisma.$transaction(async (tx) => {
        const row = await tx.billingDocument.create({
          data: doc("RV-99-00-90005"),
        });
        const stored = await tx.billingDocument.update({
          where: { id: row.id },
          data: {
            pdfKey: "billing/x.pdf",
            pdfFilename: "x.pdf",
            emailedAt: new Date(),
          },
        });
        expect(stored.pdfKey).toBe("billing/x.pdf");
        const cancelled = await tx.billingDocument.update({
          where: { id: row.id },
          data: { status: "CANCELLED" },
        });
        expect(cancelled.status).toBe("CANCELLED");
        throw ROLLBACK;
      })
    ).rejects.toBe(ROLLBACK);
  });

  it("never lets a cancelled document be issued again", async () => {
    await expect(
      prisma.$transaction(async (tx) => {
        const row = await tx.billingDocument.create({
          data: doc("RV-99-00-90008"),
        });
        await tx.billingDocument.update({
          where: { id: row.id },
          data: { status: "CANCELLED" },
        });
        await tx.billingDocument.update({
          where: { id: row.id },
          data: { status: "ISSUED" },
        });
      })
    ).rejects.toThrow(/cannot be reissued/);
  });

  it("one document per type and order, and per serial", async () => {
    await expect(
      prisma.$transaction(async (tx) => {
        await tx.billingDocument.create({
          data: { ...doc("RV-99-00-90006"), orderId: "guard-order" },
        });
        await tx.billingDocument.create({
          data: {
            ...doc("RV-99-00-90007"),
            seq: 90002,
            orderId: "guard-order",
          },
        });
      })
    ).rejects.toThrow();
  });
});
