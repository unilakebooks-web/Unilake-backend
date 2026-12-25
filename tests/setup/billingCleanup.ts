// The one way the billing integration tests clean up after themselves. The test database is shared with other
// people's runs and with the team's own checks, and the table of billing documents can never be deleted from, so
// two things are refused here and everywhere the tests use this file: deleting a document, and deleting or
// resetting a counter, of any financial year from 2024 to 2090. Real documents are made in those years; the tests
// work in 2022, 2023 and the far future (2097 to 2100) only.
import { prisma } from "../../src/lib/prisma.js";
import type { Prisma } from "../../src/generated/prisma/client.js";

const PROTECTED_FROM = 2024;
const PROTECTED_TO = 2090;

/** Throws for a financial year that real documents can be in. */
export function assertTestYear(year: number): void {
  if (year >= PROTECTED_FROM && year <= PROTECTED_TO) {
    throw new Error(
      `Refusing to clean up financial year ${year}: tests may only touch the years outside ${PROTECTED_FROM} to ${PROTECTED_TO}`
    );
  }
}

/** Deletes the counters of these years, except those a document that stays still reaches (their number is kept). */
export async function deleteTestCounters(years: number[]): Promise<void> {
  years.forEach(assertTestYear);
  const left = await prisma.billingDocument.groupBy({
    by: ["docType", "financialYear"],
    where: { financialYear: { in: years } },
    _max: { seq: true },
  });
  await prisma.documentCounter.deleteMany({
    where: {
      financialYear: { in: years },
      NOT: left.map((l) => ({
        series: l.docType,
        financialYear: l.financialYear,
      })),
    },
  });
  for (const l of left) {
    await prisma.documentCounter.upsert({
      where: {
        series_financialYear: {
          series: l.docType,
          financialYear: l.financialYear,
        },
      },
      create: {
        series: l.docType,
        financialYear: l.financialYear,
        lastSeq: l._max.seq!,
      },
      update: { lastSeq: l._max.seq! },
    });
  }
}

// A document is deleted after the ones that link to it.
const DELETE_ORDER = ["CN", "RFV", "INV", "BOS", "RV"] as const;

/**
 * Deletes the billing documents the test made, found by `where`. Refuses, and deletes nothing, when any of them is
 * in a financial year real documents are made in. The guard of the table is off for the statements only, and only
 * when there is something to delete.
 */
export async function deleteTestBillingDocuments(
  where: Prisma.BillingDocumentWhereInput
): Promise<number> {
  const found = await prisma.billingDocument.findMany({
    where,
    select: { id: true, docType: true, financialYear: true, serial: true },
  });
  if (found.length === 0) return 0;
  for (const doc of found) {
    try {
      assertTestYear(doc.financialYear);
    } catch (error) {
      throw new Error(`${(error as Error).message} (document ${doc.serial})`);
    }
  }
  const ids = found.map((d) => d.id);
  await prisma.$transaction([
    prisma.$executeRawUnsafe(
      `ALTER TABLE "billing_documents" DISABLE TRIGGER USER`
    ),
    ...DELETE_ORDER.map((docType) =>
      prisma.billingDocument.deleteMany({
        where: { id: { in: ids }, docType },
      })
    ),
    prisma.$executeRawUnsafe(
      `ALTER TABLE "billing_documents" ENABLE TRIGGER USER`
    ),
  ]);
  return found.length;
}
