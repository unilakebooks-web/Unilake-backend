import { describe, it, expect, vi } from "vitest";

vi.mock("../../src/lib/prisma.js", () => ({ prisma: {} }));
vi.mock("../../src/services/reminder.service.js", () => ({
  countBudgetUsed: vi.fn(),
  SPENT_STATUSES: [],
}));
vi.mock("../../src/services/reminderSettings.service.js", () => ({
  getReminderSettings: vi.fn(),
}));

import { describeWaiting } from "../../src/services/broadcastWaiting.service.js";

const base = {
  insideWindow: true,
  windowStartHour: 9,
  windowEndHour: 20,
  slots: 50,
};

describe("describeWaiting", () => {
  it("says nothing when nobody waits or nothing holds them", () => {
    expect(
      describeWaiting({ ...base, pending: 0, heldRecently: 0 })
    ).toBeNull();
    expect(
      describeWaiting({ ...base, pending: 5, heldRecently: 0 })
    ).toBeNull();
  });

  it("explains recipients held back for another mail in the last 24 hours", () => {
    const r = describeWaiting({ ...base, pending: 4, heldRecently: 4 })!;
    expect(r).toMatchObject({
      code: "RECENT_PROMOTION",
      pending: 4,
      heldRecently: 4,
      waitingForAllowance: 0,
    });
    expect(r.message).toBe(
      "4 of 4 recipients got another promotion or a reminder in the last 24 hours and will be sent after that."
    );
  });

  it("explains an allowance that is used up, with both numbers", () => {
    const r = describeWaiting({
      ...base,
      slots: 0,
      pending: 10,
      heldRecently: 3,
    })!;
    expect(r).toMatchObject({
      code: "DAILY_ALLOWANCE",
      heldRecently: 3,
      waitingForAllowance: 7,
    });
    expect(r.message).toContain("3 of 10 recipients got another promotion");
    expect(r.message).toContain("7 wait for today's email allowance");
    expect(
      describeWaiting({ ...base, slots: -4, pending: 2, heldRecently: 0 })!.code
    ).toBe("DAILY_ALLOWANCE");
  });

  it("is not held by the allowance while there is room for the rest", () => {
    expect(
      describeWaiting({ ...base, slots: 6, pending: 10, heldRecently: 4 })!.code
    ).toBe("RECENT_PROMOTION");
    expect(
      describeWaiting({ ...base, slots: 3, pending: 10, heldRecently: 4 })!
    ).toMatchObject({ code: "DAILY_ALLOWANCE", waitingForAllowance: 3 });
  });

  it("explains a closed send window first", () => {
    const r = describeWaiting({
      ...base,
      insideWindow: false,
      pending: 9,
      heldRecently: 0,
    })!;
    expect(r.code).toBe("OUTSIDE_WINDOW");
    expect(r.message).toContain("between 9:00 and 20:00 India time");
  });
});
