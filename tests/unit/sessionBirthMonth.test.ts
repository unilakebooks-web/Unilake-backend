import { describe, expect, it } from "vitest";
import { updateSessionSchema } from "../../src/validators/session.schema.js";

describe("birth month on a session update", () => {
  it("accepts a month name, alone or with other details", () => {
    expect(updateSessionSchema.parse({ birthMonth: "March" })).toEqual({
      birthMonth: "March",
    });
    expect(
      updateSessionSchema.safeParse({ age: 5, birthMonth: "December" }).success
    ).toBe(true);
  });

  it("stays optional", () => {
    expect(updateSessionSchema.parse({ age: 5 })).toEqual({ age: 5 });
  });

  it("refuses anything that is not a month name", () => {
    for (const birthMonth of ["", "march", "13", null, 3]) {
      expect(updateSessionSchema.safeParse({ birthMonth }).success).toBe(false);
    }
  });
});
