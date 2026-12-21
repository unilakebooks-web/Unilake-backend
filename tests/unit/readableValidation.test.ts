// The advertising email routes answer validation failures in words an admin can read.
import { describe, it, expect, vi } from "vitest";
import {
  labelPath,
  validateBodyReadable,
} from "../../src/middlewares/validateBodyReadable.js";
import {
  createCampaignSchema,
  scheduleBroadcastSchema,
} from "../../src/validators/campaign.schema.js";
import { updateSenderSchema } from "../../src/validators/sender.schema.js";
import { subscribeSchema } from "../../src/validators/newsletter.schema.js";

function messageOf(schema: never, body: unknown): string {
  const next = vi.fn();
  validateBodyReadable(schema)({ body } as never, {} as never, next);
  return next.mock.calls[0]![0]?.message ?? "";
}

describe("labelPath", () => {
  it("uses words for fields and numbers the blocks from 1", () => {
    expect(labelPath(["fromAddress"])).toBe("Sender address");
    expect(labelPath(["blocks", 2, "url"])).toBe("Block 3, link");
    expect(labelPath(["blocks"])).toBe("Content");
    expect(labelPath([])).toBe("");
  });
});

describe("readable validation messages", () => {
  it("says the sender address in words, without the old prefix or the field name", () => {
    const m = messageOf(updateSenderSchema as never, {
      fromAddress: "a@gmail.com",
      fromName: "X",
    });
    expect(m).toMatch(
      /^Sender address: The address must be on a verified domain/
    );
    expect(m).not.toMatch(/Validation failed|fromAddress/);
  });

  it("says the email address of the signup form in words, and a missing field as required", () => {
    expect(
      messageOf(subscribeSchema as never, { email: "nope", sourcePage: "p" })
    ).toBe("Email address: Enter a valid email address");
    expect(messageOf(subscribeSchema as never, { sourcePage: "p" })).toBe(
      "Email address: This is required."
    );
  });

  it("names the block and its field", () => {
    const m = messageOf(createCampaignSchema as never, {
      subject: "S",
      blocks: [
        { type: "paragraph", text: "ok" },
        { type: "button", text: "Go", url: "http://x.test" },
      ],
    });
    expect(m).toBe("Block 2, link: Button link must be a valid https:// link");
  });

  it("lists every problem once and has words for the schedule fields", () => {
    const m = messageOf(scheduleBroadcastSchema as never, {
      scheduledAt: "tomorrow",
      confirmRecipientCount: 0,
    });
    expect(m).toContain("Date and time: Enter a valid date and time");
    expect(m).toContain(
      "Number of people: Enter the number of people you saw, at least 1"
    );
  });

  it("passes a good body through, parsed", () => {
    const next = vi.fn();
    const req = { body: { email: " A@B.co ", sourcePage: "p" } };
    validateBodyReadable(subscribeSchema)(req as never, {} as never, next);
    expect(next).toHaveBeenCalledWith();
    expect(req.body.email).toBe("a@b.co");
  });
});
