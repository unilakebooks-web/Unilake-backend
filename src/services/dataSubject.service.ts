import { prisma } from "../lib/prisma.js";
import type { Prisma } from "../generated/prisma/client.js";

// Which records belong to one person. Orders carry no user id, so they are reached through their
// session. Records found only by an email address (a session started without signing in, a contact
// form) are included only when control of the address is proven: anyone can type any address.
//
// Addresses are compared with lower(column) = value in SQL on purpose: a case-insensitive Prisma
// filter is an ILIKE, where "_" in an address would match somebody else's.

export interface DataSubject {
  userId: string | null;
  /** Lowercase. */
  email: string;
  emailConfirmed: boolean;
}

type Db = Prisma.TransactionClient | typeof prisma;

export async function findSubjectSessionIds(
  subject: DataSubject,
  db: Db = prisma
): Promise<string[]> {
  const ids = new Set<string>();
  if (subject.userId) {
    const own = await db.orderSession.findMany({
      where: { userId: subject.userId },
      select: { id: true },
    });
    for (const row of own) ids.add(row.id);
  }
  if (subject.emailConfirmed) {
    const byEmail = await db.$queryRaw<{ id: string }[]>`
      SELECT s."id" FROM "order_sessions" s
      LEFT JOIN "orders" o ON o."orderSessionId" = s."id"
      WHERE s."userId" IS NULL AND s."isSample" = false
        AND (lower(s."notificationEmail") = ${subject.email} OR lower(o."notificationEmail") = ${subject.email})
    `;
    for (const row of byEmail) ids.add(row.id);
  }
  return [...ids];
}

export async function findContactEnquiryIds(
  subject: DataSubject,
  db: Db = prisma
): Promise<string[]> {
  if (!subject.emailConfirmed) return [];
  const rows = await db.$queryRaw<{ id: string }[]>`
    SELECT "id" FROM "contact_enquiries" WHERE lower("email") = ${subject.email}
  `;
  return rows.map((row) => row.id);
}

/**
 * The account or request address, and the one ticked for offers, both lowercase. None while control of
 * the address is not proven: records found by an address alone may belong to somebody else.
 */
export async function subjectAddresses(
  subject: DataSubject,
  db: Db = prisma
): Promise<string[]> {
  if (!subject.emailConfirmed) return [];
  const addresses = new Set([subject.email]);
  if (subject.userId) {
    const consent = await db.marketingConsent.findUnique({
      where: { userId: subject.userId },
      select: { email: true },
    });
    // After an erasure the column holds a hash, which is not an address.
    if (consent && !consent.email.startsWith("sha256:"))
      addresses.add(consent.email);
  }
  return [...addresses];
}

/** Whether anything is held under an address that has no account. */
export async function hasRecordsForAddress(
  subject: DataSubject,
  db: Db = prisma
): Promise<boolean> {
  if ((await findSubjectSessionIds(subject, db)).length > 0) return true;
  if ((await findContactEnquiryIds(subject, db)).length > 0) return true;
  const where = { email: subject.email };
  return (
    (await db.reminderSend.count({ where })) > 0 ||
    (await db.broadcastRecipient.count({ where })) > 0 ||
    (await db.newsletterSubscriber.count({ where })) > 0 ||
    (await db.emailOptOut.count({ where })) > 0
  );
}
