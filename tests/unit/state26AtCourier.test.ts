// The long official name of state 26 is saved in a shorter spelling the courier accepts, and that is what the
// courier is sent when the shipment is booked and again when the dimensions are pushed. Database and courier are
// pretend.
import { describe, it, expect, vi, beforeEach } from "vitest";

const prismaMock = vi.hoisted(() => ({
  orderSession: { findUnique: vi.fn(), updateMany: vi.fn() },
  order: { findUnique: vi.fn(), update: vi.fn(), updateMany: vi.fn() },
  orderAddressChange: {
    findFirst: vi.fn(async () => null),
    findMany: vi.fn(async () => []),
    count: vi.fn(async () => 0),
  },
  webhookEvent: {
    create: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(async () => undefined),
  },
  $transaction: vi.fn(),
}));
const queueMock = vi.hoisted(() => ({
  add: vi.fn(),
  addBulk: vi.fn(),
  getJob: vi.fn(),
}));
const courierMock = vi.hoisted(() => ({
  createOrder: vi.fn(),
  cancelOrder: vi.fn(),
  updateOrder: vi.fn(),
  assignAwb: vi.fn(),
  generatePickup: vi.fn(),
}));
const eventsMock = vi.hoisted(() => ({
  handleRefundEvent: vi.fn(async () => undefined),
  handleDisputeEvent: vi.fn(async () => undefined),
}));

// Self-contained: no env file, and nothing that connects anywhere when imported.
vi.mock("../../src/config/env.js", () => ({
  config: {
    nodeEnv: "test",
    frontendUrl: "https://shop.example.test",
    redis: { url: "redis://localhost:1" },
    r2: {
      endpoint: "https://r2.example.test",
      accessKeyId: "a",
      secretAccessKey: "b",
      publicBucket: "p",
      privateBucket: "q",
      publicUrlBase: "https://media.example.test",
    },
    runpod: { endpointId: "e", apiKey: "k" },
    razorpay: {
      razorpayKeyId: "rzp_test_x",
      razorpayKeySecret: "s",
      razorpayWebhookSecret: "w",
    },
    shiprocket: {
      webhookToken: "t",
      pickupLocationName: "p",
      email: "e",
      password: "p",
    },
    email: {
      resendApiKey: "re_test",
      fromAddress: "a@example.test",
      fromName: "T",
    },
    devEmailAllowlist: [],
  },
}));
vi.mock("../../src/lib/redis.js", () => ({ redisClient: {} }));
vi.mock("../../src/lib/prisma.js", () => ({ prisma: prismaMock }));
vi.mock("../../src/lib/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock("../../src/jobs/queues.js", () => ({
  sdGenerationQueue: queueMock,
  pdfCompilationQueue: queueMock,
  shiprocketQueue: queueMock,
}));
vi.mock("../../src/lib/shiprocket.js", () => courierMock);
vi.mock("../../src/lib/razorpay.js", () => ({
  verifyWebhookSignature: () => true,
  toSmallestUnit: (n: number) => n * 100,
  currencyExponent: () => 2,
  razorpay: {},
}));
vi.mock("../../src/services/refundEvents.service.js", () => eventsMock);
vi.mock("../../src/services/billing/billingFlag.js", () => ({
  isGstBillingEnabled: vi.fn(async () => false),
}));

import {
  createShipmentForSession,
  pushDimensionsAssignAwbAndSchedulePickup,
} from "../../src/services/shiprocket.service.js";

const LONG_26 = "Dadra and Nagar Haveli and Daman and Diu";
const SHORT_26 = "Dadra and Nagar Haveli";

const addressOf = (shippingState: string) => ({
  shippingName: "Asha Rao",
  shippingLine1: "12 Park Road",
  shippingLine2: null,
  shippingCity: "Silvassa",
  shippingState,
  shippingZip: "396230",
  shippingCountry: "IN",
  shippingPhone: "9876543210",
  notificationEmail: "a@example.test",
});

beforeEach(() => {
  vi.clearAllMocks();
});

describe("state 26 at the courier", () => {
  it("is booked with the short spelling when the shipment is created", async () => {
    prismaMock.orderSession.findUnique.mockResolvedValue({
      id: "s1",
      status: "SHIPMENT_QUEUED",
      comic: { id: "c1", title: "T" },
      notificationEmail: "a@example.test",
      order: {
        id: "o1",
        status: "PAID",
        cancelRequestedAt: null,
        shiprocketOrderId: null,
        coverType: "HARDCOVER",
        amount: 1000,
        previewAdvance: 0,
        ...addressOf(LONG_26),
      },
    });
    courierMock.createOrder.mockRejectedValue(new Error("stop here"));

    await expect(createShipmentForSession("s1")).rejects.toThrow("stop here");

    expect(courierMock.createOrder.mock.calls[0]![0].billing.state).toBe(
      SHORT_26
    );
  });

  it("is sent with the short spelling when the dimensions are pushed", async () => {
    prismaMock.order.findUnique.mockResolvedValue({
      id: "o1",
      status: "READY_TO_SHIP",
      awbNumber: null,
      cancelRequestedAt: null,
      shiprocketOrderId: "77",
      shiprocketShipmentId: "88",
      coverType: "HARDCOVER",
      amount: 1000,
      previewAdvance: 0,
      ...addressOf(LONG_26),
      orderSession: {
        childName: "Mia",
        notificationEmail: "a@example.test",
        comic: { id: "c1", title: "T" },
      },
    });
    courierMock.updateOrder.mockRejectedValue(new Error("stop here"));

    await expect(
      pushDimensionsAssignAwbAndSchedulePickup("o1", {
        length: 20,
        breadth: 20,
        height: 5,
        weight: 0.5,
      })
    ).rejects.toThrow("stop here");

    expect(courierMock.updateOrder.mock.calls[0]![0].billing.state).toBe(
      SHORT_26
    );
  });

  it("leaves any other state as it is", async () => {
    prismaMock.orderSession.findUnique.mockResolvedValue({
      id: "s1",
      status: "SHIPMENT_QUEUED",
      comic: { id: "c1", title: "T" },
      notificationEmail: "a@example.test",
      order: {
        id: "o1",
        status: "PAID",
        cancelRequestedAt: null,
        shiprocketOrderId: null,
        coverType: "HARDCOVER",
        amount: 1000,
        previewAdvance: 0,
        ...addressOf("Karnataka"),
      },
    });
    courierMock.createOrder.mockRejectedValue(new Error("stop here"));
    await expect(createShipmentForSession("s1")).rejects.toThrow("stop here");
    expect(courierMock.createOrder.mock.calls[0]![0].billing.state).toBe(
      "Karnataka"
    );
  });
});
