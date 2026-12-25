// The days an offer lasts: an admin may set 1 to 90, a whole number; leaving it out leaves it unchanged.
import { describe, it, expect } from "vitest";
import {
  paidPreviewCheckoutBodySchema,
  paidPreviewSettingsSchema,
} from "../../src/validators/paidPreview.schema.js";

const settings = {
  enabled: true,
  fee: "49",
  softcoverAdjustment: 49,
  hardcoverAdjustment: 150,
  previewPercent: 75,
  heading: "a",
  description: "b",
  buttonLabel: "c",
  termsText: "d",
};

describe("validDays in the admin settings", () => {
  it.each([1, 30, 90])("accepts %i", (validDays) => {
    const parsed = paidPreviewSettingsSchema.safeParse({
      ...settings,
      validDays,
    });
    expect(parsed.success).toBe(true);
    expect(parsed.success && parsed.data.validDays).toBe(validDays);
  });

  it.each([0, -5, 91, 365, 30.5, "30", null])("refuses %s", (validDays) => {
    expect(
      paidPreviewSettingsSchema.safeParse({ ...settings, validDays }).success
    ).toBe(false);
  });

  it("leaves it unchanged when it is not sent", () => {
    const parsed = paidPreviewSettingsSchema.safeParse(settings);
    expect(parsed.success).toBe(true);
    expect(
      parsed.success && "validDays" in parsed.data && parsed.data.validDays
    ).toBeFalsy();
  });

  it("says why in plain words", () => {
    const parsed = paidPreviewSettingsSchema.safeParse({
      ...settings,
      validDays: 120,
    });
    expect(!parsed.success && parsed.error.issues[0]!.message).toBe(
      "The days can be at most 90"
    );
  });
});

describe("the checkout body", () => {
  it("takes an optional state code and trims it", () => {
    expect(paidPreviewCheckoutBodySchema.parse({})).toEqual({});
    expect(paidPreviewCheckoutBodySchema.parse({ stateCode: " 09 " })).toEqual({
      stateCode: "09",
    });
  });
  it("refuses a state code that is not text", () => {
    expect(
      paidPreviewCheckoutBodySchema.safeParse({ stateCode: 9 }).success
    ).toBe(false);
  });
});
