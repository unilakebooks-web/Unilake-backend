import { describe, it, expect, vi, beforeEach } from "vitest";

// Known and accepted: a session with no owner is claimed by the first signed-in
// account that attaches to it, and that account then sees the personal details.
// The link itself is the secret, and the person who created the session attaches
// in the same visit. This test documents the behaviour so a change is noticed.

const mocks = vi.hoisted(() => ({
  findUnique: vi.fn(),
  update: vi.fn(),
}));

vi.mock("../../src/lib/prisma.js", () => ({
  prisma: {
    orderSession: { findUnique: mocks.findUnique, update: mocks.update },
  },
}));
vi.mock("../../src/lib/auth.js", () => ({
  auth: { api: { getSession: vi.fn() } },
}));
vi.mock("../../src/lib/logger.js", () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn() },
}));

import { attachUserToSession } from "../../src/services/session.service.js";
import {
  assertMayWriteDetails,
  redactSessionDetails,
} from "../../src/utils/sessionViewer.js";

describe("claiming a session with no owner", () => {
  beforeEach(() => vi.clearAllMocks());

  it("makes the signed-in caller the owner, who then sees the email", async () => {
    const ownerless = {
      id: "s1",
      userId: null,
      isSample: false,
      expiresAt: new Date(Date.now() + 3600_000),
      notificationEmail: "parent@example.com",
    };
    mocks.findUnique.mockResolvedValue(ownerless);
    mocks.update.mockImplementation(async ({ data }) => ({
      ...ownerless,
      ...data,
    }));

    const claimed = await attachUserToSession("s1", "stranger-1");
    expect(claimed.userId).toBe("stranger-1");

    const seen = redactSessionDetails(claimed, {
      userId: "stranger-1",
      isStaff: false,
    });
    expect(seen.notificationEmail).toBe("parent@example.com");
  });

  it("lets the new owner edit the cover afterwards, and refuses everyone else", async () => {
    mocks.findUnique.mockResolvedValue({ userId: "stranger-1" });
    const body = { coverType: "SOFTCOVER" };
    await expect(
      assertMayWriteDetails("s1", body, { userId: "stranger-1", isStaff: false })
    ).resolves.toBeUndefined();
    await expect(
      assertMayWriteDetails("s1", body, { userId: null, isStaff: false })
    ).rejects.toThrow();
  });

  it("still lets a creator who typed only an email and a child name attach", async () => {
    const fresh = {
      id: "s2",
      userId: null,
      isSample: false,
      expiresAt: new Date(Date.now() + 3600_000),
      notificationEmail: "parent@example.com",
      childName: "Asha",
    };
    mocks.findUnique.mockResolvedValue(fresh);
    mocks.update.mockImplementation(async ({ data }) => ({ ...fresh, ...data }));
    const claimed = await attachUserToSession("s2", "creator-1");
    expect(claimed.userId).toBe("creator-1");
  });

  it("refuses to hand an ownerless session that holds an address to a new account", async () => {
    mocks.findUnique.mockResolvedValue({
      id: "s3",
      userId: null,
      isSample: false,
      expiresAt: new Date(Date.now() + 3600_000),
      shippingLine1: "12 Rose Street",
      shippingPhone: "9999999999",
    });
    await expect(attachUserToSession("s3", "stranger-2")).rejects.toThrow(
      "Session already belongs to another user"
    );
    expect(mocks.update).not.toHaveBeenCalled();
  });

  it("is idempotent for the account that already owns the session", async () => {
    const owned = {
      id: "s4",
      userId: "owner-1",
      isSample: false,
      expiresAt: new Date(Date.now() + 3600_000),
      shippingLine1: "12 Rose Street",
    };
    mocks.findUnique.mockResolvedValue(owned);
    const again = await attachUserToSession("s4", "owner-1");
    expect(again.userId).toBe("owner-1");
    expect(mocks.update).not.toHaveBeenCalled();
  });
});
