// Serial numbers: the printed format, and the counter call (the mocked transaction stands in for Postgres;
// the real atomicity is proved by the integration test).
import { describe, it, expect, vi, beforeEach } from "vitest";

const log = vi.hoisted(() => ({
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
}));
vi.mock("../../src/lib/logger.js", () => ({ logger: log }));

import type { Prisma } from "../../src/generated/prisma/client.js";
import {
  formatSerial,
  issueSerial,
} from "../../src/services/billing/issueSerial.js";

function fakeTx(rows: unknown[][]) {
  const queryRaw = vi.fn();
  for (const r of rows) queryRaw.mockResolvedValueOnce(r);
  return {
    tx: { $queryRaw: queryRaw } as unknown as Prisma.TransactionClient,
    queryRaw,
  };
}

beforeEach(() => vi.clearAllMocks());

describe("formatSerial", () => {
  it("is series, FY label and five digits, within 16 characters", () => {
    expect(formatSerial("BOS", 2026, 1)).toBe("BOS-26-27-00001");
    expect(formatSerial("RV", 2026, 1)).toBe("RV-26-27-00001");
    expect(formatSerial("INV", 2027, 42)).toBe("INV-27-28-00042");
    expect(formatSerial("RFV", 2026, 99999)).toBe("RFV-26-27-99999");
    expect(formatSerial("CN", 2026, 12345)).toBe("CN-26-27-12345");
    for (const s of ["BOS", "RV", "INV", "RFV", "CN"] as const) {
      expect(formatSerial(s, 2026, 99999).length).toBeLessThanOrEqual(16);
      expect(formatSerial(s, 2026, 1)).not.toContain("_");
    }
  });

  it("has the lengths the approved layouts state", () => {
    expect(formatSerial("BOS", 2026, 1)).toHaveLength(15);
    expect(formatSerial("RV", 2026, 1)).toHaveLength(14);
    expect(formatSerial("INV", 2026, 1)).toHaveLength(15);
    expect(formatSerial("RFV", 2026, 1)).toHaveLength(15);
    expect(formatSerial("CN", 2026, 1)).toHaveLength(14);
  });
});

describe("issueSerial", () => {
  it("takes the next number of the series for the India financial year of the issue date", async () => {
    const { tx, queryRaw } = fakeTx([[{ lastSeq: 7 }]]);
    const issued = await issueSerial(
      tx,
      "BOS",
      new Date("2026-12-26T10:00:00+05:30")
    );
    expect(issued).toEqual({
      series: "BOS",
      financialYear: 2026,
      seq: 7,
      serial: "BOS-26-27-00007",
      issueDateIst: new Date("2026-12-26T00:00:00.000Z"),
    });
    expect(queryRaw).toHaveBeenCalledTimes(1);
    const values = queryRaw.mock.calls[0]!.slice(1);
    expect(values).toEqual(["BOS", 2026]);
  });

  it("1 April 00:15 IST (31 March in UTC) is the new financial year and restarts at 00001", async () => {
    const { tx, queryRaw } = fakeTx([[{ lastSeq: 1 }]]);
    const at = new Date("2027-04-01T00:15:00+05:30");
    const issued = await issueSerial(tx, "RV", at);
    expect(issued.serial).toBe("RV-27-28-00001");
    expect(issued.financialYear).toBe(2027);
    expect(issued.issueDateIst.toISOString()).toBe("2027-04-01T00:00:00.000Z");
    expect(queryRaw.mock.calls[0]!.slice(1)).toEqual(["RV", 2027]);
  });

  it("a Postgres bigint count is accepted", async () => {
    const { tx } = fakeTx([[{ lastSeq: 12n }]]);
    expect(
      (await issueSerial(tx, "INV", new Date("2026-12-26T10:00:00Z"))).seq
    ).toBe(12);
  });

  it("logs nothing below 90,000", async () => {
    const { tx } = fakeTx([[{ lastSeq: 89999 }]]);
    await issueSerial(tx, "BOS", new Date("2026-12-26T10:00:00Z"));
    expect(log.warn).not.toHaveBeenCalled();
    expect(log.error).not.toHaveBeenCalled();
  });

  it("warns, with a stable event name, from 90,000", async () => {
    const { tx } = fakeTx([[{ lastSeq: 90000 }]]);
    const issued = await issueSerial(
      tx,
      "BOS",
      new Date("2026-12-26T10:00:00Z")
    );
    expect(issued.serial).toBe("BOS-26-27-90000");
    expect(log.warn).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "billing_serial_near_limit",
        series: "BOS",
        financialYear: 2026,
        seq: 90000,
      }),
      expect.any(String)
    );
  });

  it("logs an error past 99,999 but still issues the number", async () => {
    const { tx } = fakeTx([[{ lastSeq: 100000 }]]);
    const issued = await issueSerial(
      tx,
      "BOS",
      new Date("2026-12-26T10:00:00Z")
    );
    expect(issued.seq).toBe(100000);
    expect(log.error).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "billing_serial_over_limit",
        seq: 100000,
      }),
      expect.any(String)
    );
  });

  it("throws if the counter returns no row, and takes no number", async () => {
    const { tx } = fakeTx([[]]);
    await expect(
      issueSerial(tx, "CN", new Date("2026-12-26T10:00:00Z"))
    ).rejects.toThrow(/no row/);
  });

  it("refuses an invalid issue date before touching the database", async () => {
    const { tx, queryRaw } = fakeTx([]);
    await expect(issueSerial(tx, "BOS", new Date("nope"))).rejects.toThrow(
      RangeError
    );
    expect(queryRaw).not.toHaveBeenCalled();
  });
});
