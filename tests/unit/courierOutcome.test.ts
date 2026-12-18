// What the courier did to a parcel, read from the stored tracking text: the words the
// failure map already knows, later return scans, case and spacing, and the customer line.
import { describe, it, expect } from "vitest";
import {
  courierOutcome,
  courierOutcomeOfOrder,
  keepsStoredOutcome,
  toShipmentIssue,
} from "../../src/utils/courierOutcome.js";
import { SHIPROCKET_STATUS_MAP } from "../../src/config/shipping.js";

describe("courierOutcome", () => {
  it.each([
    ["CANCELED", "CANCELLED"],
    ["CANCELLED", "CANCELLED"],
    ["RTO", "RETURNING"],
    ["RTO INITIATED", "RETURNING"],
    ["RTO DELIVERED", "RETURNED"],
    ["LOST", "LOST"],
  ])("reads %s as %s", (word, expected) => {
    expect(courierOutcome(word)).toBe(expected);
  });

  it("ignores case, surrounding spaces and repeated spaces", () => {
    expect(courierOutcome("  Rto   Delivered ")).toBe("RETURNED");
    expect(courierOutcome("canceled")).toBe("CANCELLED");
  });

  it("keeps recognising later return scans that are not in the failure map", () => {
    expect(courierOutcome("RTO IN TRANSIT")).toBe("RETURNING");
    expect(courierOutcome("RTO OFD")).toBe("RETURNING");
    expect(courierOutcome("RTO Delivered")).toBe("RETURNED");
  });

  it("gives null for anything else, so today's behaviour holds", () => {
    for (const word of [
      "IN TRANSIT",
      "PICKED UP",
      "DELIVERED",
      "OUT FOR DELIVERY",
      "UNDELIVERED",
      "RTOX",
      "",
      "   ",
      null,
      undefined,
    ]) {
      expect(courierOutcome(word)).toBeNull();
    }
  });

  it("recognises every word that the status map turns into a failure", () => {
    for (const [word, status] of Object.entries(SHIPROCKET_STATUS_MAP)) {
      if (status === "SHIPROCKET_FAILED") {
        expect(courierOutcome(word)).not.toBeNull();
      } else {
        expect(courierOutcome(word)).toBeNull();
      }
    }
  });
});

describe("courierOutcomeOfOrder and toShipmentIssue", () => {
  it("only applies to a failed order", () => {
    expect(
      courierOutcomeOfOrder({
        status: "SHIPROCKET_FAILED",
        trackingStatus: "RTO",
      })
    ).toBe("RETURNING");
    for (const status of [
      "SHIPPED",
      "DELIVERED",
      "READY_TO_SHIP",
      "CANCELLED",
    ] as const) {
      expect(
        courierOutcomeOfOrder({ status, trackingStatus: "CANCELED" })
      ).toBeNull();
      expect(toShipmentIssue({ status, trackingStatus: "RTO" })).toBeNull();
    }
  });

  it("is null for a failed booking that has no tracking text", () => {
    expect(
      courierOutcomeOfOrder({
        status: "SHIPROCKET_FAILED",
        trackingStatus: null,
      })
    ).toBeNull();
    expect(
      toShipmentIssue({ status: "SHIPROCKET_FAILED", trackingStatus: null })
    ).toBeNull();
  });

  it("gives the customer a code and a plain label", () => {
    expect(
      toShipmentIssue({
        status: "SHIPROCKET_FAILED",
        trackingStatus: "RTO DELIVERED",
      })
    ).toEqual({ code: "RETURNED", label: "Returned to us" });
    expect(
      toShipmentIssue({
        status: "SHIPROCKET_FAILED",
        trackingStatus: "RTO INITIATED",
      })
    ).toEqual({ code: "RETURNING", label: "On its way back to us" });
    expect(
      toShipmentIssue({
        status: "SHIPROCKET_FAILED",
        trackingStatus: "CANCELED",
      })?.code
    ).toBe("CANCELLED");
    expect(
      toShipmentIssue({ status: "SHIPROCKET_FAILED", trackingStatus: "LOST" })
        ?.code
    ).toBe("LOST");
  });
});

describe("return spellings", () => {
  it.each([
    ["RTO_DELIVERED", "RETURNED"],
    ["rto-delivered", "RETURNED"],
    ["RTO_INITIATED", "RETURNING"],
    ["RTO-IN-TRANSIT", "RETURNING"],
    ["RTO UNDELIVERED", "RETURNING"],
    ["RTO_UNDELIVERED", "RETURNING"],
    ["RTO NOT DELIVERED", "RETURNING"],
  ])("reads %s as %s", (word, expected) => {
    expect(courierOutcome(word)).toBe(expected);
  });
});

describe("keepsStoredOutcome", () => {
  const failed = (trackingStatus: string | null) => ({
    status: "SHIPROCKET_FAILED" as const,
    trackingStatus,
  });

  it.each([
    ["CANCELED", "IN TRANSIT", true],
    ["RTO INITIATED", "PICKED UP", true],
    ["LOST", "SHIPMENT DELAYED", true],
    ["CANCELED", "", true],
    ["CANCELED", "DELIVERED", false],
    ["LOST", "Delivered", false],
    ["RTO DELIVERED", "DELIVERED", true],
    ["RTO DELIVERED", "RTO ACKNOWLEDGED", true],
    ["RTO DELIVERED", "RTO IN TRANSIT", true],
    ["RTO INITIATED", "RTO DELIVERED", false],
    ["CANCELED", "RTO INITIATED", false],
  ])("stored %s, then %s: keeps %s", (stored, incoming, kept) => {
    expect(keepsStoredOutcome(failed(stored), incoming)).toBe(kept);
  });

  it("never holds back a scan where there is no outcome to protect", () => {
    expect(keepsStoredOutcome(failed(null), "IN TRANSIT")).toBe(false);
    expect(
      keepsStoredOutcome(
        { status: "SHIPPED", trackingStatus: "CANCELED" },
        "IN TRANSIT"
      )
    ).toBe(false);
  });
});

describe("a delivered report", () => {
  it.each(["SHIPROCKET_FAILED", "DELIVERED"] as const)(
    "is kept against a later ordinary scan (%s order)",
    (status) => {
      const order = { status, trackingStatus: "DELIVERED" };
      expect(keepsStoredOutcome(order, "IN TRANSIT")).toBe(true);
      expect(keepsStoredOutcome(order, "")).toBe(true);
      expect(keepsStoredOutcome(order, "RTO INITIATED")).toBe(false);
    }
  );
});
