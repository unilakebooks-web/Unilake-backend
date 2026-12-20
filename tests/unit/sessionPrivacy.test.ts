import { describe, it, expect, vi, beforeEach } from "vitest";

// Who sees the delivery address, phone and notification email behind a book link:
// the signed-in owner and staff only. Each route that returns a session is run
// with an owner, another signed-in user, an anonymous visitor and staff.

const mocks = vi.hoisted(() => ({
  getAuthSession: vi.fn(),
  sessionFindUnique: vi.fn(),
  getOrderSessionId: vi.fn(),
  updateOrderSession: vi.fn(),
  confirmSessionPhoto: vi.fn(),
  initiateCheckout: vi.fn(),
}));

vi.mock("../../src/lib/auth.js", () => ({
  auth: { api: { getSession: mocks.getAuthSession } },
}));
vi.mock("../../src/lib/prisma.js", () => ({
  prisma: { orderSession: { findUnique: mocks.sessionFindUnique } },
}));
vi.mock("../../src/lib/logger.js", () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn() },
}));
vi.mock("../../src/services/session.service.js", () => ({
  createOrderSession: vi.fn(),
  createPhotoUploadUrl: vi.fn(),
  getOrderSessionId: mocks.getOrderSessionId,
  updateOrderSession: mocks.updateOrderSession,
  confirmSessionPhoto: mocks.confirmSessionPhoto,
  triggerGeneration: vi.fn(),
  regeneratePage: vi.fn(),
  attachUserToSession: vi.fn(),
  sendToPrint: vi.fn(),
}));
vi.mock("../../src/services/checkout.service.js", () => ({
  initiateCheckout: mocks.initiateCheckout,
}));

import {
  getSessionHandler,
  updateSessionHandler,
  confirmSessionPhotoHandler,
} from "../../src/controllers/session.controller.js";
import { initiateCheckoutHandler } from "../../src/controllers/checkout.controller.js";
import { redactSessionDetails } from "../../src/utils/sessionViewer.js";

const SESSION_ID = "11111111-1111-4111-8111-111111111111";
const OWNER = { id: "owner-1", role: "USER" };
const OTHER = { id: "other-2", role: "USER" };
const STAFF = { id: "staff-3", role: "ADMIN" };

const row = (userId: string | null) => ({
  id: SESSION_ID,
  userId,
  childName: "Asha",
  age: 6,
  birthMonth: "May",
  pronounKey: "SHE",
  coverType: "HARDCOVER",
  status: "PREVIEW_READY",
  bestPhotoUrl: "sessions/x/photo.jpg",
  wsRoomToken: "ws-token",
  notificationEmail: "parent@example.com",
  shippingName: "A Parent",
  shippingLine1: "1 Road",
  shippingLine2: "Flat 2",
  shippingCity: "Pune",
  shippingState: "MH",
  shippingZip: "411001",
  shippingCountry: "IN",
  shippingPhone: "+919999999999",
});

const HIDDEN = [
  "notificationEmail",
  "shippingName",
  "shippingLine1",
  "shippingLine2",
  "shippingCity",
  "shippingState",
  "shippingZip",
  "shippingPhone",
];

function asUser(user: { id: string; role: string } | null) {
  mocks.getAuthSession.mockResolvedValue(user ? { user, session: {} } : null);
}

async function run(handler: any, req: any) {
  return new Promise<{
    status?: number;
    body?: any;
    headers: Record<string, string>;
    error?: any;
  }>((resolve) => {
    const headers: Record<string, string> = {};
    const res: any = {
      setHeader: (k: string, v: string) => {
        headers[k] = v;
        return res;
      },
      status: (status: number) => ({
        json: (body: any) => resolve({ status, body, headers }),
      }),
    };
    handler(
      { headers: {}, params: { sessionId: SESSION_ID }, body: {}, ...req },
      res,
      (error: any) => resolve({ error, headers })
    );
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getOrderSessionId.mockResolvedValue({
    ...row("owner-1"),
    pages: [],
    comic: {},
  });
  mocks.updateOrderSession.mockResolvedValue(row("owner-1"));
  mocks.confirmSessionPhoto.mockResolvedValue({ session: row("owner-1") });
  mocks.sessionFindUnique.mockResolvedValue({ userId: "owner-1" });
  mocks.initiateCheckout.mockResolvedValue({
    orderId: "o1",
    razorpayOrderId: "rzp_1",
    amount: 49900,
    currency: "INR",
    displayAmount: "499.00",
    notificationEmail: "parent@example.com",
  });
});

describe("GET session", () => {
  it("shows everything to the owner", async () => {
    asUser(OWNER);
    const out = await run(getSessionHandler, {});
    expect(out.body.data.notificationEmail).toBe("parent@example.com");
    expect(out.body.data.shippingPhone).toBe("+919999999999");
    expect(out.body.data.detailsHidden).toBeUndefined();
    expect(out.headers["Cache-Control"]).toBe("no-store");
  });

  it.each([
    ["anonymous", null],
    ["another signed-in user", OTHER],
  ])(
    "hides the personal details from %s and keeps the rest",
    async (_n, user) => {
      asUser(user);
      const out = await run(getSessionHandler, {});
      for (const f of HIDDEN) expect(out.body.data[f]).toBeNull();
      expect(out.body.data.detailsHidden).toBe(true);
      expect(out.body.data.childName).toBe("Asha");
      expect(out.body.data.age).toBe(6);
      expect(out.body.data.birthMonth).toBeNull();
      expect(out.body.data.shippingCountry).toBe("IN");
      expect(out.body.data.wsRoomToken).toBe("ws-token");
      expect(out.body.data.status).toBe("PREVIEW_READY");
      expect(out.body.data.pages).toEqual([]);
      expect(out.headers["Cache-Control"]).toBe("no-store");
    }
  );

  it("shows everything to staff", async () => {
    asUser(STAFF);
    const out = await run(getSessionHandler, {});
    expect(out.body.data.shippingLine1).toBe("1 Road");
  });

  it("hides the details of a session with no owner from an anonymous visitor", async () => {
    asUser(null);
    mocks.getOrderSessionId.mockResolvedValue(row(null));
    const out = await run(getSessionHandler, {});
    expect(out.body.data.notificationEmail).toBeNull();
    expect(out.body.data.detailsHidden).toBe(true);
  });

  it("keeps the birth month on a session with no owner, so it can be carried to another photo", async () => {
    asUser(null);
    mocks.getOrderSessionId.mockResolvedValue(row(null));
    const out = await run(getSessionHandler, {});
    expect(out.body.data.birthMonth).toBe("May");
  });

  it("treats a failing login lookup as anonymous", async () => {
    mocks.getAuthSession.mockRejectedValue(new Error("down"));
    const out = await run(getSessionHandler, {});
    expect(out.body.data.notificationEmail).toBeNull();
  });
});

describe("PATCH session", () => {
  it("returns the full row to the owner", async () => {
    asUser(OWNER);
    const out = await run(updateSessionHandler, {
      body: { notificationEmail: "new@example.com" },
    });
    expect(out.status).toBe(200);
    expect(out.body.data.shippingName).toBe("A Parent");
    expect(out.headers["Cache-Control"]).toBe("no-store");
  });

  it.each([
    ["anonymous", null],
    ["another signed-in user", OTHER],
  ])(
    "refuses a personal field from %s on an owned session",
    async (_n, user) => {
      asUser(user);
      const a = await run(updateSessionHandler, {
        body: { shippingLine1: "9 Other Rd" },
      });
      expect(a.error?.statusCode).toBe(403);
      const b = await run(updateSessionHandler, {
        body: { notificationEmail: "x@example.com" },
      });
      expect(b.error?.statusCode).toBe(403);
      expect(mocks.updateOrderSession).not.toHaveBeenCalled();
    }
  );

  it.each([
    ["anonymous", null],
    ["another signed-in user", OTHER],
  ])(
    "refuses the book and price fields from %s on an owned session",
    async (_n, user) => {
      asUser(user);
      for (const body of [
        { coverType: "SOFTCOVER" },
        { shippingCountry: "US" },
        { childName: "Mira" },
        { age: 7 },
        { birthMonth: "June" },
        { pronounKey: "SHE" },
      ]) {
        const out = await run(updateSessionHandler, { body });
        expect(out.error?.statusCode).toBe(403);
      }
      expect(mocks.updateOrderSession).not.toHaveBeenCalled();
    }
  );

  it("lets the owner change the book and price fields", async () => {
    asUser(OWNER);
    const out = await run(updateSessionHandler, {
      body: { coverType: "SOFTCOVER", shippingCountry: "IN", age: 7 },
    });
    expect(out.status).toBe(200);
    expect(mocks.updateOrderSession).toHaveBeenCalled();
  });

  it("lets anyone change the book fields on a session with no owner; the answer is redacted", async () => {
    asUser(null);
    mocks.sessionFindUnique.mockResolvedValue({ userId: null });
    mocks.updateOrderSession.mockResolvedValue(row(null));
    const out = await run(updateSessionHandler, {
      body: { childName: "Mira", age: 7, coverType: "SOFTCOVER" },
    });
    expect(out.status).toBe(200);
    expect(mocks.updateOrderSession).toHaveBeenCalled();
    expect(out.body.data.notificationEmail).toBeNull();
    expect(out.body.data.detailsHidden).toBe(true);
  });

  it("lets anyone write personal fields on a session with no owner yet", async () => {
    asUser(null);
    mocks.sessionFindUnique.mockResolvedValue({ userId: null });
    mocks.updateOrderSession.mockResolvedValue(row(null));
    const out = await run(updateSessionHandler, {
      body: { notificationEmail: "new@example.com" },
    });
    expect(out.status).toBe(200);
    expect(out.body.data.notificationEmail).toBeNull();
  });

  it("lets staff write personal and book fields on an owned session", async () => {
    asUser(STAFF);
    const out = await run(updateSessionHandler, {
      body: { shippingLine1: "x", coverType: "SOFTCOVER" },
    });
    expect(out.status).toBe(200);
    expect(mocks.updateOrderSession).toHaveBeenCalled();
  });

  it("does not treat a sub-admin as staff on the public session routes", async () => {
    asUser({ id: "sub-4", role: "SUB_ADMIN" });
    mocks.sessionFindUnique.mockResolvedValue({ userId: "owner-1" });
    const out = await run(updateSessionHandler, {
      body: { coverType: "SOFTCOVER" },
    });
    expect(out.error?.statusCode ?? out.error?.status).toBe(403);
    const read = await run(getSessionHandler, {});
    expect(read.body.data.detailsHidden).toBe(true);
  });

  it("refuses an address written to a session with no owner", async () => {
    asUser(null);
    mocks.sessionFindUnique.mockResolvedValue({ userId: null });
    const out = await run(updateSessionHandler, {
      body: { shippingLine1: "1 Road" },
    });
    expect(out.error?.message).toBe("Sign in first, then add the delivery address.");
    expect(mocks.updateOrderSession).not.toHaveBeenCalled();
  });

  it("passes a missing session on to the service for its own answer", async () => {
    asUser(null);
    mocks.sessionFindUnique.mockResolvedValue(null);
    await run(updateSessionHandler, {
      body: { notificationEmail: "a@example.com" },
    });
    expect(mocks.updateOrderSession).toHaveBeenCalled();
  });
});

describe("photo confirm", () => {
  it("returns the row to the owner and a redacted row to others", async () => {
    asUser(OWNER);
    const owner = await run(confirmSessionPhotoHandler, { body: { key: "k" } });
    expect(owner.body.data.session.shippingZip).toBe("411001");

    asUser(OTHER);
    const other = await run(confirmSessionPhotoHandler, { body: { key: "k" } });
    expect(other.body.data.session.shippingZip).toBeNull();
    expect(other.body.data.session.detailsHidden).toBe(true);
    expect(other.body.data.session.bestPhotoUrl).toBe("sessions/x/photo.jpg");
    expect(other.headers["Cache-Control"]).toBe("no-store");
  });
});

describe("checkout", () => {
  it("returns the email to the owner and every money field unchanged", async () => {
    asUser(OWNER);
    const out = await run(initiateCheckoutHandler, { body: {} });
    expect(out.body.data).toEqual({
      orderId: "o1",
      razorpayOrderId: "rzp_1",
      amount: 49900,
      currency: "INR",
      displayAmount: "499.00",
      notificationEmail: "parent@example.com",
    });
    expect(out.headers["Cache-Control"]).toBe("no-store");
  });

  it.each([
    ["anonymous", null],
    ["another signed-in user", OTHER],
  ])(
    "withholds the email from %s and changes nothing else",
    async (_n, user) => {
      asUser(user);
      const out = await run(initiateCheckoutHandler, { body: {} });
      expect(out.body.data).toEqual({
        orderId: "o1",
        razorpayOrderId: "rzp_1",
        amount: 49900,
        currency: "INR",
        displayAmount: "499.00",
        notificationEmail: null,
      });
    }
  );

  it("hands the service the same arguments as before", async () => {
    asUser(OWNER);
    await run(initiateCheckoutHandler, { body: {} });
    expect(mocks.initiateCheckout).toHaveBeenCalledWith(SESSION_ID, {
      couponCode: undefined,
      callerUserId: undefined,
      callerIp: undefined,
    });
  });
});

describe("redactSessionDetails", () => {
  it("does not change the input object", () => {
    const original = row("owner-1");
    redactSessionDetails(original, { userId: null, isStaff: false });
    expect(original.notificationEmail).toBe("parent@example.com");
  });
});
