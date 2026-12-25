import { describe, it, expect, vi, beforeEach } from "vitest";

const prismaMock = vi.hoisted(() => ({
  orderSession: {
    findUnique: vi.fn(),
    findUniqueOrThrow: vi.fn(),
    updateMany: vi.fn(),
  },
  order: { findUnique: vi.fn() },
}));

vi.mock("../../src/lib/prisma.js", () => ({ prisma: prismaMock }));
vi.mock("../../src/lib/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock("../../src/lib/r2.js", () => ({}));
vi.mock("../../src/services/notification.service.js", () => ({}));
vi.mock("../../src/utils/usageLimiter.js", () => ({
  reservePreviewJobs: vi.fn(),
  releasePreviewJobs: vi.fn(),
  hitLimit: vi.fn(),
}));
vi.mock("../../src/jobs/queues.js", () => ({
  sdGenerationQueue: { add: vi.fn(), addBulk: vi.fn() },
  shiprocketQueue: { add: vi.fn(), addBulk: vi.fn() },
  pdfCompilationQueue: { add: vi.fn(), addBulk: vi.fn() },
}));

import {
  updateOrderSession,
  FIELDS_LOCKED_STATUSES,
  POST_PAYMENT_STATUSES,
  EXPIRY_EXEMPT_STATUSES,
} from "../../src/services/session.service.js";
import { ConflictError } from "../../src/utils/errors.js";

const PAID_MESSAGE =
  "This order can no longer be changed here. Please contact us if something needs to change.";

const future = new Date(Date.now() + 60 * 60 * 1000);

// Statuses where a plain edit (name, cover, address, notification email) through
// the book link is refused, and statuses where it is still allowed.
const LOCKED = [
  "PAID",
  "GENERATING_PAID",
  "PAID_PAGES_READY",
  "CONFIRMED",
  "COMPILING_PDF",
  "PDF_FAILED",
  "SHIPMENT_QUEUED",
  "SHIPMENT_FAILED",
  "COMPLETED",
];
const UNPAID = [
  "CREATED",
  "PHOTO_UPLOADED",
  "GENERATING_PREVIEW",
  "PREVIEW_READY",
];

const ADDRESS = [
  "shippingName",
  "shippingLine1",
  "shippingLine2",
  "shippingCity",
  "shippingState",
  "shippingZip",
  "shippingCountry",
  "shippingPhone",
];
const FIELDS: Record<string, unknown> = {
  childName: "Mia",
  age: 6,
  pronounKey: "SHE",
  coverType: "HARDCOVER",
  ...Object.fromEntries(ADDRESS.map((f) => [f, "x"])),
};

function arrange(status: string, orderStatus?: string | null) {
  prismaMock.orderSession.findUnique.mockResolvedValue({
    id: "s1",
    status,
    expiresAt: future,
    isSample: false,
  });
  prismaMock.order.findUnique.mockResolvedValue(
    orderStatus ? { status: orderStatus } : null
  );
  prismaMock.orderSession.updateMany.mockResolvedValue({ count: 1 });
  prismaMock.orderSession.findUniqueOrThrow.mockResolvedValue({
    id: "s1",
    status,
  });
}

describe("updateOrderSession lock", () => {
  beforeEach(() => vi.resetAllMocks());

  it("does not change the two existing status lists", () => {
    expect(POST_PAYMENT_STATUSES).toEqual([
      "PAID",
      "GENERATING_PAID",
      "PAID_PAGES_READY",
      "CONFIRMED",
    ]);
    expect(EXPIRY_EXEMPT_STATUSES).not.toContain("FAILED");
    expect([...FIELDS_LOCKED_STATUSES].sort()).toEqual([...LOCKED].sort());
  });

  describe.each(LOCKED)("status %s", (status) => {
    it.each(Object.keys(FIELDS))("refuses %s", async (field) => {
      arrange(status);
      await expect(
        updateOrderSession("s1", { [field]: FIELDS[field] } as never)
      ).rejects.toThrow(new ConflictError(PAID_MESSAGE));
      expect(prismaMock.orderSession.updateMany).not.toHaveBeenCalled();
    });

    it("refuses notificationEmail", async () => {
      arrange(status);
      await expect(
        updateOrderSession("s1", { notificationEmail: "a@b.co" })
      ).rejects.toThrow(new ConflictError(PAID_MESSAGE));
      expect(prismaMock.orderSession.updateMany).not.toHaveBeenCalled();
    });
  });

  describe.each(UNPAID)("unpaid status %s", (status) => {
    it("still accepts every field and notificationEmail", async () => {
      arrange(status);
      await updateOrderSession("s1", {
        ...FIELDS,
        notificationEmail: "a@b.co",
      } as never);
      expect(prismaMock.orderSession.updateMany).toHaveBeenCalledTimes(1);
      expect(prismaMock.order.findUnique).not.toHaveBeenCalled();
    });
  });

  describe("FAILED", () => {
    it.each(["PAID", "CANCELLED", "CONFIRMED"])(
      "with a %s order is locked, including the email",
      async (orderStatus) => {
        arrange("FAILED", orderStatus);
        await expect(
          updateOrderSession("s1", { childName: "Mia" })
        ).rejects.toThrow(new ConflictError(PAID_MESSAGE));
        await expect(
          updateOrderSession("s1", { shippingName: "x" })
        ).rejects.toThrow(new ConflictError(PAID_MESSAGE));
        await expect(
          updateOrderSession("s1", { notificationEmail: "a@b.co" })
        ).rejects.toThrow(new ConflictError(PAID_MESSAGE));
        expect(prismaMock.orderSession.updateMany).not.toHaveBeenCalled();
      }
    );

    it("with no order (failed before payment) is not locked", async () => {
      arrange("FAILED", null);
      await updateOrderSession("s1", { childName: "Mia" });
      expect(prismaMock.orderSession.updateMany).toHaveBeenCalledTimes(1);
    });

    it("with an unpaid CREATED order is not locked", async () => {
      arrange("FAILED", "CREATED");
      await updateOrderSession("s1", { notificationEmail: "a@b.co" });
      expect(prismaMock.orderSession.updateMany).toHaveBeenCalledTimes(1);
    });

    it("looks the order up once, by session id", async () => {
      arrange("FAILED", "PAID");
      await updateOrderSession("s1", { childName: "Mia" }).catch(() => {});
      expect(prismaMock.order.findUnique).toHaveBeenCalledTimes(1);
      expect(prismaMock.order.findUnique.mock.calls[0]?.[0].where).toEqual({
        orderSessionId: "s1",
      });
    });
  });

  describe("state 26", () => {
    it("is saved in the short spelling the courier accepts, and any other state as typed", async () => {
      arrange("PREVIEW_READY");
      await updateOrderSession("s1", {
        shippingState: "Dadra and Nagar Haveli and Daman and Diu",
      });
      expect(
        prismaMock.orderSession.updateMany.mock.calls[0]![0].data.shippingState
      ).toBe("Dadra and Nagar Haveli");
      await updateOrderSession("s1", { shippingState: "Karnataka" });
      expect(
        prismaMock.orderSession.updateMany.mock.calls[1]![0].data.shippingState
      ).toBe("Karnataka");
    });
  });

  describe("AWAITING_PAYMENT", () => {
    it("still accepts notificationEmail alone", async () => {
      arrange("AWAITING_PAYMENT");
      await updateOrderSession("s1", { notificationEmail: "a@b.co" });
      expect(prismaMock.orderSession.updateMany).toHaveBeenCalledTimes(1);
    });

    it.each(["childName", "age", "pronounKey", "coverType"])(
      "still refuses %s with the original wording",
      async (field) => {
        arrange("AWAITING_PAYMENT");
        await expect(
          updateOrderSession("s1", { [field]: FIELDS[field] } as never)
        ).rejects.toThrow(
          `Cannot edit ${field}: session is at status AWAITING_PAYMENT and these fields are locked at checkout. Only notificationEmail can be updated.`
        );
      }
    );

    it("refuses a mix of locked and unlocked fields and saves nothing", async () => {
      arrange("AWAITING_PAYMENT");
      await expect(
        updateOrderSession("s1", {
          childName: "Mia",
          notificationEmail: "a@b.co",
        })
      ).rejects.toThrow(
        "Cannot edit childName: session is at status AWAITING_PAYMENT and these fields are locked at checkout. Only notificationEmail can be updated."
      );
      expect(prismaMock.orderSession.updateMany).not.toHaveBeenCalled();
    });
  });

  describe("guarded final write and response", () => {
    it("writes with the status the lock decision used", async () => {
      arrange("PREVIEW_READY");
      await updateOrderSession("s1", { childName: "Mia" });
      expect(prismaMock.orderSession.updateMany).toHaveBeenCalledWith({
        where: { id: "s1", status: "PREVIEW_READY" },
        data: { childName: "Mia" },
      });
    });

    it("refuses with the neutral message when the status moved (count 0)", async () => {
      arrange("PREVIEW_READY");
      prismaMock.orderSession.updateMany.mockResolvedValue({ count: 0 });
      await expect(
        updateOrderSession("s1", { childName: "Mia" })
      ).rejects.toThrow(/changed while the details were being saved/);
      expect(prismaMock.orderSession.findUniqueOrThrow).not.toHaveBeenCalled();
    });

    it.each(["PREVIEW_READY", "AWAITING_PAYMENT", "FAILED"])(
      "guards the write by status at %s",
      async (status) => {
        arrange(status);
        await updateOrderSession("s1", { notificationEmail: "a@b.co" });
        expect(
          prismaMock.orderSession.updateMany.mock.calls[0]?.[0].where
        ).toEqual({ id: "s1", status });
      }
    );

    it.each(["CREATED", "PHOTO_UPLOADED", "GENERATING_PREVIEW"])(
      "does not guard the write by status at %s",
      async (status) => {
        arrange(status);
        await updateOrderSession("s1", { childName: "Mia" });
        expect(
          prismaMock.orderSession.updateMany.mock.calls[0]?.[0].where
        ).toEqual({ id: "s1" });
      }
    );

    it("returns the re-read session row with every field", async () => {
      arrange("PREVIEW_READY");
      const row = {
        id: "s1",
        status: "PREVIEW_READY",
        childName: "Mia",
        age: 6,
        pronounKey: "SHE",
        coverType: "HARDCOVER",
        notificationEmail: "a@b.co",
        shippingName: "x",
      };
      prismaMock.orderSession.findUniqueOrThrow.mockResolvedValue(row);
      const result = await updateOrderSession("s1", { childName: "Mia" });
      expect(result).toEqual(row);
      expect(prismaMock.orderSession.findUniqueOrThrow).toHaveBeenCalledWith({
        where: { id: "s1" },
      });
    });
  });
});

describe("updateOrderSession extra lock cases", () => {
  beforeEach(() => vi.resetAllMocks());

  const CHANGED = /changed while the details were being saved/;

  it.each([
    ["AWAITING_PAYMENT", null],
    ["FAILED", null],
  ])(
    "refuses when the guarded write matches no row at %s",
    async (status, orderStatus) => {
      arrange(status, orderStatus);
      prismaMock.orderSession.updateMany.mockResolvedValue({ count: 0 });
      const input =
        status === "AWAITING_PAYMENT"
          ? { notificationEmail: "a@b.co" }
          : { childName: "Mia" };
      await expect(updateOrderSession("s1", input)).rejects.toThrow(CHANGED);
      expect(prismaMock.orderSession.updateMany).toHaveBeenCalledTimes(1);
      expect(prismaMock.orderSession.findUniqueOrThrow).not.toHaveBeenCalled();
    }
  );

  it.each(["PAID", "CONFIRMED"])(
    "at %s a mix of notificationEmail and a locked field is refused and names no field",
    async (status) => {
      arrange(status);
      await expect(
        updateOrderSession("s1", {
          notificationEmail: "a@b.co",
          childName: "Mia",
        })
      ).rejects.toThrow(new ConflictError(PAID_MESSAGE));
      expect(prismaMock.orderSession.updateMany).not.toHaveBeenCalled();
    }
  );

  it("at a status that is locked but not paid, the message names only the fields the request tried to change", async () => {
    arrange("AWAITING_PAYMENT");
    await expect(
      updateOrderSession("s1", {
        notificationEmail: "a@b.co",
        childName: "Mia",
        age: 7,
      })
    ).rejects.toThrow(
      "Cannot edit childName, age: session is at status AWAITING_PAYMENT and these fields are locked at checkout. Only notificationEmail can be updated."
    );
    expect(prismaMock.orderSession.updateMany).not.toHaveBeenCalled();
  });

  it("passes exactly the changed fields to the write for one unpaid edit", async () => {
    arrange("PREVIEW_READY");
    await updateOrderSession("s1", {
      childName: "Mia",
      age: 6,
      notificationEmail: "a@b.co",
    });
    expect(prismaMock.orderSession.updateMany).toHaveBeenCalledTimes(1);
    expect(prismaMock.orderSession.updateMany).toHaveBeenCalledWith({
      where: { id: "s1", status: "PREVIEW_READY" },
      data: { childName: "Mia", age: 6, notificationEmail: "a@b.co" },
    });
  });

  it("an expired FAILED session with a PAID order gets the expiry refusal first", async () => {
    // Pre-existing behaviour: the expiry check runs before the paid lock, so
    // the customer sees the expiry text, not the paid text. The edit is still
    // refused and nothing is written.
    arrange("FAILED", "PAID");
    prismaMock.orderSession.findUnique.mockResolvedValue({
      id: "s1",
      status: "FAILED",
      expiresAt: new Date(Date.now() - 60 * 60 * 1000),
      isSample: false,
    });
    await expect(
      updateOrderSession("s1", { childName: "Mia" })
    ).rejects.toThrow(new ConflictError("This session has expired."));
    expect(prismaMock.order.findUnique).not.toHaveBeenCalled();
    expect(prismaMock.orderSession.updateMany).not.toHaveBeenCalled();
  });

  it.each(["GENERATING_PREVIEW", "PHOTO_UPLOADED"])(
    "at %s the write has no status condition, and a count of 0 still refuses as changed",
    async (status) => {
      arrange(status);
      prismaMock.orderSession.updateMany.mockResolvedValue({ count: 0 });
      await expect(
        updateOrderSession("s1", { childName: "Mia" })
      ).rejects.toThrow(CHANGED);
      expect(prismaMock.orderSession.updateMany).toHaveBeenCalledWith({
        where: { id: "s1" },
        data: { childName: "Mia" },
      });
    }
  );
});

describe("a book whose data was deleted", () => {
  beforeEach(() => vi.resetAllMocks());

  it.each(["CREATED", "AWAITING_PAYMENT"])(
    "takes no address or email back while %s",
    async (status) => {
      arrange(status, "CREATED");
      prismaMock.orderSession.findUnique.mockResolvedValue({
        id: "s1",
        status,
        expiresAt: future,
        isSample: false,
        filesDeletedAt: new Date(),
        photoDeletedAt: new Date(),
      });
      await expect(
        updateOrderSession("s1", {
          shippingName: "x",
          notificationEmail: "p@example.com",
        })
      ).rejects.toMatchObject({ code: expect.any(String) });
      expect(prismaMock.orderSession.updateMany).not.toHaveBeenCalled();
    }
  );
});
