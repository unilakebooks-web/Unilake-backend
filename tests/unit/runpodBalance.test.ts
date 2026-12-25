// The once-a-day balance check, with the database, the mail and the network mocked: quiet hours, one read and one
// mail per India day, a failed read that never throws, and an invoiced account that is never mailed.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const db = vi.hoisted(() => ({
  systemConfig: {
    findUnique: vi.fn(),
    updateMany: vi.fn(),
    createMany: vi.fn(),
    upsert: vi.fn(),
    deleteMany: vi.fn(),
  },
}));
const settings = vi.hoisted(() => ({
  teamAlertEmails: ["a@example.test"] as string[],
  runpod: { apiKey: "test-key", lowBalanceUsd: 10 },
}));
const notify = vi.hoisted(() => vi.fn());
const warn = vi.hoisted(() => vi.fn());
const logError = vi.hoisted(() => vi.fn());

vi.mock("../../src/lib/prisma.js", () => ({ prisma: db }));
vi.mock("../../src/lib/logger.js", () => ({
  logger: { info: vi.fn(), warn, error: logError, debug: vi.fn() },
}));
vi.mock("../../src/config/env.js", () => ({ config: settings }));
vi.mock("../../src/services/teamMail.service.js", () => ({
  notifyTeamLowRunpodBalance: notify,
}));

import {
  checkRunpodBalance,
  readRunpodBalance,
} from "../../src/services/runpodBalance.service.js";

// 11:00 in India on 20 December, the first scheduled run of the day.
const ELEVEN = new Date("2026-12-20T05:30:00Z");
const fetchMock = vi.fn();

const answer = (body: unknown, status = 200) =>
  Promise.resolve(
    new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    })
  );

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal("fetch", fetchMock);
  settings.teamAlertEmails = ["a@example.test"];
  settings.runpod = { apiKey: "test-key", lowBalanceUsd: 10 };
  db.systemConfig.updateMany.mockResolvedValue({ count: 1 });
  db.systemConfig.createMany.mockResolvedValue({ count: 0 });
  db.systemConfig.findUnique.mockResolvedValue(null);
  db.systemConfig.upsert.mockResolvedValue({});
  db.systemConfig.deleteMany.mockResolvedValue({ count: 1 });
  notify.mockResolvedValue(1);
  fetchMock.mockImplementation(() =>
    answer({ balanceAmount: 4.2, billingMode: "PREPAID" })
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("reading the balance", () => {
  it("asks the billing endpoint with the key as a bearer token and a time limit", async () => {
    expect(await readRunpodBalance()).toEqual({
      amountUsd: 4.2,
      prepaid: true,
    });
    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(url).toBe("https://api.runpod.io/v2/billing/balance");
    expect(init.headers.Authorization).toBe("Bearer test-key");
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it("throws on a refused key and on an answer without a balance", async () => {
    fetchMock.mockImplementationOnce(() => answer({ title: "Forbidden" }, 403));
    await expect(readRunpodBalance()).rejects.toThrow("HTTP 403");
    fetchMock.mockImplementationOnce(() => answer({ billingMode: "PREPAID" }));
    await expect(readRunpodBalance()).rejects.toThrow("without a balance");
  });
});

describe("the daily check", () => {
  it("mails once when the balance is under the limit, with the spend since yesterday", async () => {
    db.systemConfig.findUnique.mockResolvedValue({ value: "2026-12-19:5.7" });
    expect(await checkRunpodBalance(ELEVEN)).toBe(1);
    const [balance, spent] = notify.mock.calls[0] ?? [];
    expect(balance).toBe(4.2);
    expect(spent).toBeCloseTo(1.5);
    expect(db.systemConfig.upsert.mock.calls[0]?.[0].update).toEqual({
      value: "2026-12-20:4.2",
    });
  });

  it("does not know the spend when the last reading is older or lower", async () => {
    db.systemConfig.findUnique.mockResolvedValue({ value: "2026-12-17:5.7" });
    await checkRunpodBalance(ELEVEN);
    expect(notify.mock.calls[0]?.[1]).toBeNull();
    db.systemConfig.findUnique.mockResolvedValue({ value: "2026-12-19:2" });
    await checkRunpodBalance(ELEVEN);
    expect(notify.mock.calls[1]?.[1]).toBeNull();
  });

  it("sends nothing when the balance is at or over the limit", async () => {
    fetchMock.mockImplementation(() =>
      answer({ balanceAmount: 10, billingMode: "PREPAID" })
    );
    expect(await checkRunpodBalance(ELEVEN)).toBe(0);
    expect(notify).not.toHaveBeenCalled();
    // The reading is still kept, for tomorrow's spend.
    expect(db.systemConfig.upsert).toHaveBeenCalledTimes(1);
  });

  it("uses the limit from the setting", async () => {
    settings.runpod.lowBalanceUsd = 3;
    expect(await checkRunpodBalance(ELEVEN)).toBe(0);
    expect(notify).not.toHaveBeenCalled();
  });

  it("never mails an invoiced account", async () => {
    fetchMock.mockImplementation(() =>
      answer({ balanceAmount: 0, billingMode: "POSTPAID" })
    );
    expect(await checkRunpodBalance(ELEVEN)).toBe(0);
    expect(notify).not.toHaveBeenCalled();
  });

  it("does nothing in the quiet hours, without addresses or without a key", async () => {
    expect(await checkRunpodBalance(new Date("2026-12-20T04:29:00Z"))).toBe(0);
    settings.teamAlertEmails = [];
    expect(await checkRunpodBalance(ELEVEN)).toBe(0);
    settings.teamAlertEmails = ["a@example.test"];
    settings.runpod.apiKey = "";
    expect(await checkRunpodBalance(ELEVEN)).toBe(0);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(db.systemConfig.updateMany).not.toHaveBeenCalled();
  });

  it("reads only once per India day", async () => {
    db.systemConfig.updateMany.mockResolvedValue({ count: 0 });
    expect(await checkRunpodBalance(ELEVEN)).toBe(0);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("keeps the day once the mail went out, and does not give it back", async () => {
    expect(await checkRunpodBalance(ELEVEN)).toBe(1);
    expect(db.systemConfig.deleteMany).not.toHaveBeenCalled();
    // The day is taken now, so the next run reads and sends nothing.
    db.systemConfig.updateMany.mockResolvedValue({ count: 0 });
    expect(await checkRunpodBalance(ELEVEN)).toBe(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it("gives the day back when the mail found no room, so the next run tries again", async () => {
    notify.mockResolvedValueOnce(0);
    expect(await checkRunpodBalance(ELEVEN)).toBe(0);
    expect(db.systemConfig.deleteMany).toHaveBeenCalledWith({
      where: { key: "runpod_balance_checked_on", value: "2026-12-20" },
    });
    // The reading is not kept, so the spend since yesterday is still known on the retry.
    expect(db.systemConfig.upsert).not.toHaveBeenCalled();
    expect(await checkRunpodBalance(ELEVEN)).toBe(1);
    expect(notify).toHaveBeenCalledTimes(2);
    expect(db.systemConfig.upsert).toHaveBeenCalledTimes(1);
  });

  it("gives the day back when the mail throws", async () => {
    notify.mockRejectedValueOnce(new Error("mail"));
    expect(await checkRunpodBalance(ELEVEN)).toBe(0);
    expect(db.systemConfig.deleteMany).toHaveBeenCalledTimes(1);
  });

  it("keeps the day when the balance is healthy", async () => {
    fetchMock.mockImplementation(() =>
      answer({ balanceAmount: 50, billingMode: "PREPAID" })
    );
    expect(await checkRunpodBalance(ELEVEN)).toBe(0);
    expect(db.systemConfig.deleteMany).not.toHaveBeenCalled();
  });

  it("a failed read does not throw and logs one error a day, and is read again by the next run", async () => {
    fetchMock.mockImplementation(() => answer({ title: "Forbidden" }, 403));
    await expect(checkRunpodBalance(ELEVEN)).resolves.toBe(0);
    // An error, not a warning, so an alert rule on errors sees a key without the right to read the balance.
    expect(logError).toHaveBeenCalledTimes(1);
    expect(warn).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
    expect(db.systemConfig.deleteMany).toHaveBeenCalledTimes(1);
    // The warning of the day is already taken.
    db.systemConfig.updateMany
      .mockResolvedValueOnce({ count: 1 })
      .mockResolvedValueOnce({ count: 0 });
    await checkRunpodBalance(ELEVEN);
    expect(logError).toHaveBeenCalledTimes(1);
  });

  it("a network failure or a failing database does not throw either", async () => {
    fetchMock.mockRejectedValue(new TypeError("fetch failed"));
    await expect(checkRunpodBalance(ELEVEN)).resolves.toBe(0);
    db.systemConfig.updateMany.mockRejectedValue(new Error("database"));
    await expect(checkRunpodBalance(ELEVEN)).resolves.toBe(0);
  });
});
