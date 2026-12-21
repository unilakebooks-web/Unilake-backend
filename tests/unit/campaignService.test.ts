// The pure parts of the campaign layer: names, capacity warnings, schedule rules, the click redirect, the
// birth month clock.
import { describe, it, expect, vi, beforeEach } from "vitest";

const db = vi.hoisted(() => ({
  emailLink: { findUnique: vi.fn(), update: vi.fn() },
  broadcastRecipient: { updateMany: vi.fn() },
}));
vi.mock("../../src/lib/prisma.js", () => ({ prisma: db }));
vi.mock("../../src/lib/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock("../../src/config/env.js", () => ({
  config: { frontendUrl: "https://shop.example.test" },
}));
vi.mock("../../src/services/broadcast.service.js", () => ({}));
vi.mock("../../src/services/reminderSettings.service.js", () => ({}));
vi.mock("../../src/services/broadcastWaiting.service.js", () => ({}));

import {
  audienceForSegment,
  capacityInfo,
  checkScheduleTime,
  legacyColumns,
  makeSlug,
} from "../../src/services/campaign.service.js";
import {
  isSafeRedirectTarget,
  resolveClick,
} from "../../src/services/emailClick.service.js";
import { currentBirthMonthName } from "../../src/utils/birthMonth.js";

describe("makeSlug", () => {
  it("is readable, lowercase, and different every time", () => {
    const a = makeSlug("Diwali Sale: 20% off!");
    expect(a).toMatch(/^diwali-sale-20-off-[0-9a-f]{6}$/);
    expect(makeSlug("Diwali Sale: 20% off!")).not.toBe(a);
  });

  it("falls back for a subject with no latin letters", () => {
    expect(makeSlug("दिवाली")).toMatch(/^campaign-[0-9a-f]{6}$/);
  });
});

describe("legacyColumns and audienceForSegment", () => {
  it("fills the old columns from the blocks", () => {
    expect(
      legacyColumns("Subject", [
        { type: "paragraph", text: "One" },
        { type: "heading", text: "Head" },
        { type: "paragraph", text: "Two" },
      ])
    ).toEqual({ heading: "Head", message: "One\n\nTwo" });
    expect(
      legacyColumns("Subject", [
        { type: "button", text: "Go", url: "https://x.test" },
      ])
    ).toEqual({
      heading: "Subject",
      message: "",
    });
  });

  it("customer segments include customers who never ticked the box", () => {
    expect(audienceForSegment("CUSTOMERS")).toBe("OPTED_IN_AND_CUSTOMERS");
    expect(audienceForSegment("BOUGHT_COMIC")).toBe("OPTED_IN_AND_CUSTOMERS");
    expect(audienceForSegment("CONFIRMED_SUBSCRIBERS")).toBe("OPTED_IN_ONLY");
    expect(audienceForSegment("PREVIEW_NOT_PAID")).toBe("OPTED_IN_ONLY");
    expect(audienceForSegment("BIRTH_MONTH")).toBe("OPTED_IN_ONLY");
  });
});

describe("capacityInfo", () => {
  const settings = { dailyBudget: 130, reminderReserve: 30 }; // 100 a day for campaigns

  it("no warning when it finishes in a day inside the plan", () => {
    expect(capacityInfo(80, settings)).toMatchObject({
      daysToFinish: 1,
      warning: null,
    });
  });

  it("warns when it takes more than a day, and shows the numbers", () => {
    const info = capacityInfo(250, settings);
    expect(info.daysToFinish).toBe(3);
    expect(info.warning).toBe("MORE_THAN_ONE_DAY");
    expect(info.capacity).toMatchObject({
      dailyCapacity: 100,
      planDailyLimit: 100,
      planMonthlyLimit: 3000,
      keepDays: 7,
    });
  });

  it("warns when the daily budget is above what the plan allows, or it cannot finish in the days a send is kept", () => {
    expect(
      capacityInfo(400, { dailyBudget: 530, reminderReserve: 30 }).warning
    ).toBe("OVER_PLAN_LIMIT");
    expect(
      capacityInfo(250, { dailyBudget: 530, reminderReserve: 30 }).warning
    ).toBe("OVER_PLAN_LIMIT");
    expect(capacityInfo(800, settings).warning).toBe("OVER_KEEP_LIMIT");
    expect(
      capacityInfo(10, { dailyBudget: 30, reminderReserve: 30 })
    ).toMatchObject({ daysToFinish: 0, warning: "NO_ROOM" });
  });
});

describe("checkScheduleTime", () => {
  const NOW = new Date("2026-12-21T06:00:00Z"); // 11:30 in India
  const window = { windowStartHour: 9, windowEndHour: 20 };

  it("accepts a time inside the window, ahead and not too far", () => {
    expect(() =>
      checkScheduleTime(new Date("2026-12-22T05:00:00Z"), NOW, window)
    ).not.toThrow(); // 10:30 IST
  });

  it("refuses the past, the next few minutes, and more than 30 days", () => {
    expect(() =>
      checkScheduleTime(new Date("2026-12-21T05:00:00Z"), NOW, window)
    ).toThrow(/10 minutes/);
    expect(() =>
      checkScheduleTime(new Date("2026-12-21T06:05:00Z"), NOW, window)
    ).toThrow(/10 minutes/);
    expect(() =>
      checkScheduleTime(new Date("2027-02-05T05:00:00Z"), NOW, window)
    ).toThrow(/30 days/);
  });

  it("refuses a time outside the send window in India time, start inclusive and end exclusive", () => {
    expect(() =>
      checkScheduleTime(new Date("2026-12-22T17:00:00Z"), NOW, window)
    ).toThrow(/9:00 and 20:00/); // 22:30 IST
    expect(() =>
      checkScheduleTime(new Date("2026-12-22T03:29:00Z"), NOW, window)
    ).toThrow(); // 08:59 IST
    expect(() =>
      checkScheduleTime(new Date("2026-12-22T03:30:00Z"), NOW, window)
    ).not.toThrow(); // 09:00 IST
    expect(() =>
      checkScheduleTime(new Date("2026-12-22T14:30:00Z"), NOW, window)
    ).toThrow(); // 20:00 IST
  });
});

describe("birth month clock", () => {
  it("uses the month in India, not in UTC", () => {
    expect(currentBirthMonthName(new Date("2026-12-31T20:00:00Z"))).toBe(
      "January"
    ); // 01:30 IST on 1 January
    expect(currentBirthMonthName(new Date("2026-12-31T10:00:00Z"))).toBe(
      "December"
    );
    expect(currentBirthMonthName(new Date("2026-07-15T00:00:00Z"))).toBe(
      "July"
    );
  });
});

describe("click redirect", () => {
  beforeEach(() => vi.resetAllMocks());
  const TOKEN = "B".repeat(22);

  it("only sends on to a plain https link", () => {
    expect(isSafeRedirectTarget("https://shop.example.test/x")).toBe(true);
    for (const bad of [
      "http://x.test",
      "javascript:alert(1)",
      "https://u:p@x.test",
      "//x.test",
      "x",
    ]) {
      expect(isSafeRedirectTarget(bad)).toBe(false);
    }
  });

  it("counts the click and returns the stored target", async () => {
    db.emailLink.findUnique.mockResolvedValue({
      targetUrl: "https://shop.example.test/books?utm_source=email",
      recipientId: "r1",
    });
    expect(await resolveClick(TOKEN, true)).toBe(
      "https://shop.example.test/books?utm_source=email"
    );
    expect(db.emailLink.update).toHaveBeenCalledWith({
      where: { token: TOKEN },
      data: { clickCount: { increment: 1 } },
    });
    expect(db.broadcastRecipient.updateMany).toHaveBeenCalledWith({
      where: { id: "r1" },
      data: { clickCount: { increment: 1 } },
    });
    expect(db.broadcastRecipient.updateMany.mock.calls[1]![0].where).toEqual({
      id: "r1",
      firstClickedAt: null,
    });
  });

  it("does not count a HEAD request, and goes to the home page for an unknown token or an unsafe target", async () => {
    db.emailLink.findUnique.mockResolvedValue({
      targetUrl: "https://shop.example.test/a",
      recipientId: "r1",
    });
    expect(await resolveClick(TOKEN, false)).toBe(
      "https://shop.example.test/a"
    );
    expect(db.emailLink.update).not.toHaveBeenCalled();
    db.emailLink.findUnique.mockResolvedValue(null);
    expect(await resolveClick(TOKEN, true)).toBe("https://shop.example.test");
    expect(await resolveClick("bad token!", true)).toBe(
      "https://shop.example.test"
    );
    db.emailLink.findUnique.mockResolvedValue({
      targetUrl: "javascript:alert(1)",
      recipientId: "r1",
    });
    expect(await resolveClick(TOKEN, true)).toBe("https://shop.example.test");
  });

  it("still redirects when counting fails", async () => {
    db.emailLink.findUnique.mockResolvedValue({
      targetUrl: "https://shop.example.test/a",
      recipientId: "r1",
    });
    db.emailLink.update.mockRejectedValue(new Error("db down"));
    expect(await resolveClick(TOKEN, true)).toBe("https://shop.example.test/a");
  });
});
