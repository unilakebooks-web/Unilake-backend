import { describe, it, expect, vi, beforeEach } from "vitest";

// Known and accepted: a session with no owner is claimed by the first signed-in
// account that attaches to it, and that account then sees the personal details.
// The link itself is the secret, and the person who created the session attaches
// in the same visit. This test documents the behaviour so a change is noticed.

const mocks = vi.hoisted(() => ({
  findUnique: vi.fn(),
  updateMany: vi.fn(),
}));

vi.mock("../../src/lib/prisma.js", () => ({
  prisma: {
    orderSession: { findUnique: mocks.findUnique, updateMany: mocks.updateMany },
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

const future = () => new Date(Date.now() + 3600_000);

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
    mocks.findUnique
      .mockResolvedValueOnce(ownerless)
      .mockResolvedValueOnce({ ...ownerless, userId: "stranger-1" });
    mocks.updateMany.mockResolvedValue({ count: 1 });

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
    mocks.findUnique
      .mockResolvedValueOnce(fresh)
      .mockResolvedValueOnce({ ...fresh, userId: "creator-1" });
    mocks.updateMany.mockResolvedValue({ count: 1 });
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
    expect(mocks.updateMany).not.toHaveBeenCalled();
  });

  it.each([
    "shippingName",
    "shippingLine1",
    "shippingLine2",
    "shippingCity",
    "shippingState",
    "shippingZip",
    "shippingPhone",
  ])("refuses an ownerless session that holds only %s", async (field) => {
    mocks.findUnique.mockResolvedValue({
      id: "s3b",
      userId: null,
      isSample: false,
      expiresAt: new Date(Date.now() + 3600_000),
      [field]: "x",
    });
    await expect(attachUserToSession("s3b", "stranger-3")).rejects.toThrow(
      "Session already belongs to another user"
    );
    expect(mocks.updateMany).not.toHaveBeenCalled();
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
    expect(mocks.updateMany).not.toHaveBeenCalled();
  });

  it("claims only while the session has no owner", async () => {
    mocks.findUnique
      .mockResolvedValueOnce({ id: "s5", userId: null, isSample: false, expiresAt: future() })
      .mockResolvedValueOnce({ id: "s5", userId: "a", isSample: false });
    mocks.updateMany.mockResolvedValue({ count: 1 });
    await attachUserToSession("s5", "a");
    expect(mocks.updateMany).toHaveBeenCalledWith({
      where: { id: "s5", userId: null },
      data: { userId: "a" },
    });
  });

  it("gives the conflict to the second of two callers that race", async () => {
    mocks.findUnique
      .mockResolvedValueOnce({ id: "s6", userId: null, isSample: false, expiresAt: future() })
      .mockResolvedValueOnce({ id: "s6", userId: "first", isSample: false });
    mocks.updateMany.mockResolvedValue({ count: 0 });
    await expect(attachUserToSession("s6", "second")).rejects.toThrow(
      "Session already belongs to another user"
    );
  });

  it("treats a lost race by the same account as success", async () => {
    mocks.findUnique
      .mockResolvedValueOnce({ id: "s7", userId: null, isSample: false, expiresAt: future() })
      .mockResolvedValueOnce({ id: "s7", userId: "same", isSample: false });
    mocks.updateMany.mockResolvedValue({ count: 0 });
    const out = await attachUserToSession("s7", "same");
    expect(out.userId).toBe("same");
  });

  it("refuses the address fields on a session with no owner, but not the email or book fields", async () => {
    mocks.findUnique.mockResolvedValue({ userId: null });
    const anon = { userId: null, isStaff: false };
    await expect(
      assertMayWriteDetails("s8", { shippingLine1: "x" }, anon)
    ).rejects.toThrow("Sign in first, then add the delivery address.");
    await expect(
      assertMayWriteDetails("s8", { shippingPhone: "1" }, { userId: "u", isStaff: false })
    ).rejects.toThrow("Sign in first");
    await expect(
      assertMayWriteDetails(
        "s8",
        { notificationEmail: "a@b.c", childName: "A", shippingCountry: "IN" },
        anon
      )
    ).resolves.toBeUndefined();
    await expect(
      assertMayWriteDetails("s8", { shippingLine1: "x" }, { userId: "a", isStaff: true })
    ).resolves.toBeUndefined();
  });
});
