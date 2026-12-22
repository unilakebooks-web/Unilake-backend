// Choosing the usable and the movable credit from the one read of an account's purchases.
import { describe, it, expect, vi } from "vitest";

vi.mock("../../src/lib/prisma.js", () => ({ prisma: {} }));

import {
  pickMovableCredit,
  pickUsableCredit,
  type CreditCandidate,
} from "../../src/services/paidPreviewCredit.service.js";

const now = new Date("2027-01-10T12:00:00Z");
const book = { id: "mine", userId: "u1", comicId: "c1" };
const row = (over: Partial<CreditCandidate>) =>
  ({
    id: "pp",
    orderSessionId: "other",
    movedAt: null,
    heldAt: null,
    ...over,
  }) as CreditCandidate;

describe("the usable credit", () => {
  it("is the purchase on this very book, before an earlier-expiring one of another", () => {
    const other = row({ id: "a", orderSessionId: "other" });
    const own = row({ id: "b", orderSessionId: "mine" });
    expect(pickUsableCredit([other, own], book)?.id).toBe("b");
  });

  it("is the first (earliest to expire) when none is on this book, and none when there are none", () => {
    const rows = [row({ id: "a" }), row({ id: "b", orderSessionId: "third" })];
    expect(pickUsableCredit(rows, book)?.id).toBe("a");
    expect(pickUsableCredit([], book)).toBeNull();
  });
});

describe("the movable credit", () => {
  it("is never the purchase on this book, or one already moved", () => {
    const rows = [
      row({ id: "own", orderSessionId: "mine" }),
      row({ id: "moved", movedAt: new Date("2027-01-01T00:00:00Z") }),
      row({ id: "ok", orderSessionId: "third" }),
    ];
    expect(pickMovableCredit(rows, book, now)?.id).toBe("ok");
    expect(pickMovableCredit(rows.slice(0, 2), book, now)).toBeNull();
  });

  it("is not one that an unpaid order holds right now, but is once the hold has run out", () => {
    const held = (minutesAgo: number) =>
      row({ heldAt: new Date(now.getTime() - minutesAgo * 60_000) });
    expect(pickMovableCredit([held(1)], book, now)).toBeNull();
    expect(pickMovableCredit([held(24 * 60)], book, now)).not.toBeNull();
  });
});
