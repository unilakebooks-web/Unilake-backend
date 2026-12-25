// The month the summary and the pack are asked for, and the query and body checks of the billing document routes.
import { describe, expect, it } from "vitest";
import { parseReportMonth } from "../../src/services/billing/reportMonth.js";
import {
  adminBillingDocumentsQuerySchema,
  billingDocumentParamsSchema,
  cancelBillingDocumentSchema,
  gstMonthQuerySchema,
} from "../../src/validators/billingDocument.schema.js";

describe("parseReportMonth", () => {
  it("reads December 2026 in India time", () => {
    const m = parseReportMonth("2026-12")!;
    expect(m.firstDay.toISOString()).toBe("2026-12-01T00:00:00.000Z");
    expect(m.nextFirstDay.toISOString()).toBe("2027-01-01T00:00:00.000Z");
    expect(m.lastDay.toISOString()).toBe("2026-12-31T00:00:00.000Z");
    // 00:00 IST is 18:30 the evening before in UTC.
    expect(m.since.toISOString()).toBe("2026-11-30T18:30:00.000Z");
    expect(m.until.toISOString()).toBe("2026-12-31T18:30:00.000Z");
  });

  it("knows the length of February in a leap year and the year end", () => {
    expect(
      parseReportMonth("2028-02")!.lastDay.toISOString().slice(0, 10)
    ).toBe("2028-02-29");
    expect(
      parseReportMonth("2027-02")!.lastDay.toISOString().slice(0, 10)
    ).toBe("2027-02-28");
    expect(parseReportMonth("2026-12")!.nextFirstDay.getUTCFullYear()).toBe(
      2027
    );
  });

  it("the month of 1 April starts the new financial year at midnight IST", () => {
    const m = parseReportMonth("2027-04")!;
    expect(m.since.toISOString()).toBe("2027-03-31T18:30:00.000Z");
  });

  it("refuses text that is not a month", () => {
    for (const bad of [
      "2026-13",
      "2026-00",
      "2026-1",
      "26-12",
      "2026/12",
      "",
      "2026-12-01",
      " 2026-12",
    ]) {
      expect(parseReportMonth(bad)).toBeNull();
    }
  });
});

describe("gstMonthQuerySchema", () => {
  it("accepts a real month from 2026", () => {
    expect(gstMonthQuerySchema.safeParse({ month: "2026-12" }).success).toBe(
      true
    );
  });
  it("refuses a missing month, a bad month and a month before the first documents", () => {
    expect(gstMonthQuerySchema.safeParse({}).success).toBe(false);
    expect(gstMonthQuerySchema.safeParse({ month: "2026-13" }).success).toBe(
      false
    );
    expect(gstMonthQuerySchema.safeParse({ month: "2019-04" }).success).toBe(
      false
    );
  });
});

describe("adminBillingDocumentsQuerySchema", () => {
  it("has defaults and reads the financial year both ways", () => {
    const r = adminBillingDocumentsQuerySchema.parse({});
    expect(r.page).toBe(1);
    expect(r.pageSize).toBe(25);
    expect(
      adminBillingDocumentsQuerySchema.parse({ financialYear: "2026" })
        .financialYear
    ).toBe(2026);
    expect(
      adminBillingDocumentsQuerySchema.parse({ financialYear: "26-27" })
        .financialYear
    ).toBe(2026);
  });
  it("refuses a financial year whose two halves do not follow each other", () => {
    expect(
      adminBillingDocumentsQuerySchema.safeParse({ financialYear: "26-28" })
        .success
    ).toBe(false);
    expect(
      adminBillingDocumentsQuerySchema.safeParse({ financialYear: "abc" })
        .success
    ).toBe(false);
  });
  it("refuses an unknown type or status, a big page size and a reversed range", () => {
    expect(
      adminBillingDocumentsQuerySchema.safeParse({ docType: "XYZ" }).success
    ).toBe(false);
    expect(
      adminBillingDocumentsQuerySchema.safeParse({ status: "DELETED" }).success
    ).toBe(false);
    expect(
      adminBillingDocumentsQuerySchema.safeParse({ pageSize: "101" }).success
    ).toBe(false);
    expect(
      adminBillingDocumentsQuerySchema.safeParse({
        from: "2026-12-05",
        to: "2026-12-01",
      }).success
    ).toBe(false);
    expect(
      adminBillingDocumentsQuerySchema.safeParse({ from: "2026-02-31" }).success
    ).toBe(false);
  });
});

describe("cancelBillingDocumentSchema and the id", () => {
  it("needs a reason of 3 to 300 characters, trimmed", () => {
    expect(
      cancelBillingDocumentSchema.parse({ reason: "  Wrong state  " }).reason
    ).toBe("Wrong state");
    expect(
      cancelBillingDocumentSchema.safeParse({ reason: "  a " }).success
    ).toBe(false);
    expect(cancelBillingDocumentSchema.safeParse({}).success).toBe(false);
    expect(
      cancelBillingDocumentSchema.safeParse({ reason: "x".repeat(301) }).success
    ).toBe(false);
  });
  it("the id must be a uuid", () => {
    expect(billingDocumentParamsSchema.safeParse({ id: "nope" }).success).toBe(
      false
    );
    expect(
      billingDocumentParamsSchema.safeParse({
        id: "3f6a1c2e-0000-4000-8000-000000000001",
      }).success
    ).toBe(true);
  });
});
