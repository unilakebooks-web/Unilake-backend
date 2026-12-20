import { prisma } from "../lib/prisma.js";

// The unread counts on the admin sidebar. "Unread" is what arrived since this staff member last opened
// that list, kept per person. It says nothing about whether anyone has dealt with it.

export type UnreadSection = "orders" | "contactEnquiries";

/**
 * When this staff member last opened the list. The first time there is no row yet: counting starts
 * now, so a new staff member is not told that every old record is new.
 */
async function lastSeen(userId: string, section: UnreadSection): Promise<Date> {
  const key = { userId_section: { userId, section } };
  const row = await prisma.staffSeen.findUnique({ where: key });
  if (row) return row.seenAt;

  const seenAt = new Date();
  await prisma.staffSeen.createMany({
    data: [{ userId, section, seenAt }],
    skipDuplicates: true,
  });
  return seenAt;
}

/** Paid orders only. billIssuedAt is the payment time; an order without a bill is dated by checkout. */
async function countNewOrders(userId: string): Promise<number> {
  const since = await lastSeen(userId, "orders");
  return prisma.order.count({
    where: {
      status: { notIn: ["CREATED", "CANCELLED"] },
      OR: [
        { billIssuedAt: { gt: since } },
        { billIssuedAt: null, createdAt: { gt: since } },
      ],
    },
  });
}

async function countNewEnquiries(userId: string): Promise<number> {
  const since = await lastSeen(userId, "contactEnquiries");
  return prisma.contactEnquiry.count({ where: { createdAt: { gt: since } } });
}

/** A sub-admin has no enquiry pages, so gets no enquiry count. */
export async function getUnreadCounts(userId: string, withEnquiries: boolean) {
  const [orders, contactEnquiries] = await Promise.all([
    countNewOrders(userId),
    withEnquiries ? countNewEnquiries(userId) : null,
  ]);
  return { orders, contactEnquiries };
}

export async function markSeen(userId: string, section: UnreadSection) {
  const seenAt = new Date();
  await prisma.staffSeen.upsert({
    where: { userId_section: { userId, section } },
    create: { userId, section, seenAt },
    update: { seenAt },
  });
}
