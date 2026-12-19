import { describe, it, expect, vi, beforeEach } from "vitest";

const prismaMock = vi.hoisted(() => ({
  $queryRaw: vi.fn(),
  webhookEvent: { updateMany: vi.fn() },
}));
const configMock = vi.hoisted(() => ({
  paymentMessageRetentionDays: 400,
  paymentMessagePurgeEnabled: false,
}));
vi.mock("../../src/lib/prisma.js", () => ({ prisma: prismaMock }));
vi.mock("../../src/config/env.js", () => ({ config: configMock }));
vi.mock("../../src/lib/logger.js", () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn() },
}));

import { DAY_MS } from "../../src/config/dataDeletion.js";
import { PAYMENT_MESSAGE_PURGE_BATCH } from "../../src/config/paymentMessages.js";
import { logger } from "../../src/lib/logger.js";
import { purgePaymentMessages } from "../../src/services/paymentMessagePurge.service.js";

// Each test runs on a later day, past the once-a-day guard.
let now = Date.UTC(2030, 0, 1);
const nextDay = () => new Date((now += DAY_MS));

const row = (id: string) => ({
  id,
  payloadJson: {
    payload: { payment: { entity: { id: "p", email: "a@example.com" } } },
  },
});

beforeEach(() => {
  prismaMock.$queryRaw.mockReset();
  prismaMock.webhookEvent.updateMany
    .mockReset()
    .mockResolvedValue({ count: 1 });
  vi.mocked(logger.info).mockClear();
  configMock.paymentMessagePurgeEnabled = false;
});

describe("purgePaymentMessages", () => {
  it("report only: logs the two counts and writes nothing", async () => {
    prismaMock.$queryRaw.mockResolvedValue([{ total: 7, due: 2 }]);
    const at = nextDay();
    expect(await purgePaymentMessages(at)).toBe(0);
    expect(prismaMock.webhookEvent.updateMany).not.toHaveBeenCalled();
    expect(prismaMock.$queryRaw.mock.calls[0]![1]).toEqual(
      new Date(at.getTime() - 400 * DAY_MS)
    );
    expect(logger.info).toHaveBeenCalledWith(
      { withPersonalDetails: 7, due: 2 },
      expect.any(String)
    );
  });

  it("does nothing a second time on the same day", async () => {
    prismaMock.$queryRaw.mockResolvedValue([{ total: 0, due: 0 }]);
    const at = nextDay();
    await purgePaymentMessages(at);
    await purgePaymentMessages(new Date(at.getTime() + DAY_MS - 1));
    expect(prismaMock.$queryRaw).toHaveBeenCalledTimes(1);
  });

  it("when on, rewrites due rows without the personal details, batch after batch", async () => {
    configMock.paymentMessagePurgeEnabled = true;
    const first = Array.from({ length: PAYMENT_MESSAGE_PURGE_BATCH }, (_, i) =>
      row(`a${i}`)
    );
    prismaMock.$queryRaw
      .mockResolvedValueOnce(first)
      .mockResolvedValueOnce([row("b")]);
    expect(await purgePaymentMessages(nextDay())).toBe(
      PAYMENT_MESSAGE_PURGE_BATCH + 1
    );
    expect(prismaMock.$queryRaw).toHaveBeenCalledTimes(2);
    expect(prismaMock.webhookEvent.updateMany).toHaveBeenLastCalledWith({
      where: { id: "b" },
      data: { payloadJson: { payload: { payment: { entity: { id: "p" } } } } },
    });
  });

  it("when on with nothing due, writes nothing", async () => {
    configMock.paymentMessagePurgeEnabled = true;
    prismaMock.$queryRaw.mockResolvedValue([]);
    expect(await purgePaymentMessages(nextDay())).toBe(0);
    expect(prismaMock.webhookEvent.updateMany).not.toHaveBeenCalled();
  });
});
