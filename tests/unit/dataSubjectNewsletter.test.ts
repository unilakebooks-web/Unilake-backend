// Whether anything is held under an address with no account now includes a newsletter signup.
import { describe, it, expect, vi, beforeEach } from "vitest";

const db = vi.hoisted(() => ({
  $queryRaw: vi.fn(async () => []),
  orderSession: { findMany: vi.fn(async () => []) },
  contactEnquiry: { findMany: vi.fn(async () => []) },
  reminderSend: { count: vi.fn(async () => 0) },
  broadcastRecipient: { count: vi.fn(async () => 0) },
  newsletterSubscriber: { count: vi.fn(async () => 0) },
  emailOptOut: { count: vi.fn(async () => 0) },
}));
vi.mock("../../src/lib/prisma.js", () => ({ prisma: db }));

import { hasRecordsForAddress } from "../../src/services/dataSubject.service.js";

const subject = { userId: null, email: "a@example.com", emailConfirmed: true };

describe("hasRecordsForAddress", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    db.newsletterSubscriber.count.mockResolvedValue(0);
  });

  it("is true when only a newsletter signup is held", async () => {
    db.newsletterSubscriber.count.mockResolvedValue(1);
    expect(await hasRecordsForAddress(subject as never, db as never)).toBe(
      true
    );
    expect(db.newsletterSubscriber.count).toHaveBeenCalledWith({
      where: { email: "a@example.com" },
    });
  });

  it("is false when nothing is held", async () => {
    expect(await hasRecordsForAddress(subject as never, db as never)).toBe(
      false
    );
  });
});
