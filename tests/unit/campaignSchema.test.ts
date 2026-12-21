import { describe, it, expect, vi } from "vitest";
import {
  campaignBlocksSchema,
  createCampaignSchema,
  scheduleBroadcastSchema,
  updateCampaignSchema,
  validateCreateBroadcast,
  validateUpdateBroadcast,
} from "../../src/validators/campaign.schema.js";
import { updateSenderSchema } from "../../src/validators/sender.schema.js";
import { subscribeSchema } from "../../src/validators/newsletter.schema.js";

const ok = [
  { type: "heading", text: "Hello" },
  { type: "paragraph", text: "Body" },
  { type: "button", text: "Go", url: "https://shop.example.test/x" },
  { type: "image", url: "https://img.example.test/a.jpg", alt: "A cover" },
];

describe("campaign blocks", () => {
  it("accepts the four block types", () => {
    expect(campaignBlocksSchema.safeParse(ok).success).toBe(true);
  });

  it("refuses empty, too many and too long content", () => {
    expect(campaignBlocksSchema.safeParse([]).success).toBe(false);
    expect(
      campaignBlocksSchema.safeParse(Array.from({ length: 31 }, () => ok[1]))
        .success
    ).toBe(false);
    expect(
      campaignBlocksSchema.safeParse(
        Array.from({ length: 5 }, () => ({
          type: "paragraph",
          text: "x".repeat(3000),
        }))
      ).success
    ).toBe(false);
    expect(
      campaignBlocksSchema.safeParse([{ type: "heading", text: "a\nb" }])
        .success
    ).toBe(false);
  });

  it("refuses links that are not https or carry a user part, and an image without alt text", () => {
    for (const url of [
      "http://x.test/",
      "javascript:alert(1)",
      "https://user:pw@x.test/",
      "x.test",
    ]) {
      expect(
        campaignBlocksSchema.safeParse([{ type: "button", text: "Go", url }])
          .success
      ).toBe(false);
    }
    expect(
      campaignBlocksSchema.safeParse([
        { type: "image", url: "https://i.test/a.jpg", alt: " " },
      ]).success
    ).toBe(false);
    expect(
      campaignBlocksSchema.safeParse([
        {
          type: "image",
          url: "https://i.test/a.jpg",
          alt: "a",
          linkUrl: "http://x.test",
        },
      ]).success
    ).toBe(false);
  });

  it("refuses an unknown block type", () => {
    expect(
      campaignBlocksSchema.safeParse([{ type: "script", text: "x" }]).success
    ).toBe(false);
  });
});

describe("campaign create and update", () => {
  it("create needs a subject and blocks; BOUGHT_COMIC needs a comic", () => {
    expect(
      createCampaignSchema.safeParse({ subject: "S", blocks: ok }).success
    ).toBe(true);
    expect(createCampaignSchema.safeParse({ blocks: ok }).success).toBe(false);
    expect(
      createCampaignSchema.safeParse({
        subject: "S",
        blocks: ok,
        segment: "BOUGHT_COMIC",
      }).success
    ).toBe(false);
    expect(
      createCampaignSchema.safeParse({
        subject: "S",
        blocks: ok,
        segment: "BOUGHT_COMIC",
        segmentComicId: "0f0e0d0c-0000-4000-8000-000000000001",
      }).success
    ).toBe(true);
    expect(
      createCampaignSchema.safeParse({
        subject: "S",
        blocks: ok,
        segment: "EVERYONE",
      }).success
    ).toBe(false);
  });

  it("update can clear the image and the segment with null, and refuses an empty body", () => {
    expect(
      updateCampaignSchema.safeParse({
        headerImageUrl: null,
        segment: null,
        preheader: null,
      }).success
    ).toBe(true);
    expect(updateCampaignSchema.safeParse({}).success).toBe(false);
  });

  it("schedule needs an ISO time and a count", () => {
    expect(
      scheduleBroadcastSchema.safeParse({
        scheduledAt: "2026-12-30T10:00:00+05:30",
        confirmRecipientCount: 3,
      }).success
    ).toBe(true);
    expect(
      scheduleBroadcastSchema.safeParse({
        scheduledAt: "tomorrow",
        confirmRecipientCount: 3,
      }).success
    ).toBe(false);
    expect(
      scheduleBroadcastSchema.safeParse({
        scheduledAt: "2026-12-30T10:00:00Z",
        confirmRecipientCount: 0,
      }).success
    ).toBe(false);
  });
});

function run(middleware: typeof validateCreateBroadcast, body: unknown) {
  const req = { body } as never as { body: unknown };
  const next = vi.fn();
  middleware(req as never, {} as never, next);
  return { req, error: next.mock.calls[0]?.[0] };
}

describe("the create and update routes keep the old body rules", () => {
  it("an old style body is checked by the old schema (heading and message required)", () => {
    expect(
      run(validateCreateBroadcast, { subject: "S", message: "m" }).error
    ).toBeDefined();
    expect(
      run(validateCreateBroadcast, { subject: "S", heading: "h", message: "m" })
        .error
    ).toBeUndefined();
  });

  it("a body with blocks is checked by the campaign schema", () => {
    expect(
      run(validateCreateBroadcast, { subject: "S", blocks: ok }).error
    ).toBeUndefined();
    expect(
      run(validateCreateBroadcast, { subject: "S", blocks: [] }).error
    ).toBeDefined();
  });

  it("an update with only old keys is checked by the old schema, with a new key by the new one", () => {
    expect(
      run(validateUpdateBroadcast, { heading: "h" }).error
    ).toBeUndefined();
    expect(run(validateUpdateBroadcast, {}).error).toBeDefined();
    expect(
      run(validateUpdateBroadcast, { segment: "CUSTOMERS" }).error
    ).toBeUndefined();
    expect(
      run(validateUpdateBroadcast, { segment: "NOPE" }).error
    ).toBeDefined();
  });
});

describe("sender settings", () => {
  it("accepts an address on a verified domain, lowercased", () => {
    const r = updateSenderSchema.safeParse({
      fromAddress: "Hello@News.UnilakeKids.com",
      fromName: "UniLake Kids",
    });
    expect(r.success && r.data.fromAddress).toBe("hello@news.unilakekids.com");
  });

  it("refuses another domain, a look-alike domain and an unsafe name", () => {
    expect(
      updateSenderSchema.safeParse({
        fromAddress: "a@gmail.com",
        fromName: "X",
      }).success
    ).toBe(false);
    expect(
      updateSenderSchema.safeParse({
        fromAddress: "a@news.unilakekids.com.evil.test",
        fromName: "X",
      }).success
    ).toBe(false);
    expect(
      updateSenderSchema.safeParse({
        fromAddress: "a@evilunilakekids.com",
        fromName: "X",
      }).success
    ).toBe(false);
    for (const fromName of ["", "A <b@c.d>", 'A "B"', "A\nB", "x".repeat(61)]) {
      expect(
        updateSenderSchema.safeParse({
          fromAddress: "a@unilakekids.com",
          fromName,
        }).success
      ).toBe(false);
    }
  });
});

describe("newsletter subscribe body", () => {
  const base = {
    email: " Maya@Example.com ",
    sourcePage: "home-footer",
    formAgeMs: 9000,
  };

  it("accepts the minimum and lowercases the address", () => {
    const r = subscribeSchema.safeParse(base);
    expect(r.success && r.data.email).toBe("maya@example.com");
  });

  it("accepts a first name and an age band, refuses unknown bands, bad addresses and a missing source page", () => {
    expect(
      subscribeSchema.safeParse({ ...base, firstName: "Asha", ageBand: "3-5" })
        .success
    ).toBe(true);
    expect(
      subscribeSchema.safeParse({ ...base, ageBand: "teen" }).success
    ).toBe(false);
    expect(subscribeSchema.safeParse({ ...base, email: "nope" }).success).toBe(
      false
    );
    expect(subscribeSchema.safeParse({ ...base, sourcePage: "" }).success).toBe(
      false
    );
    expect(
      subscribeSchema.safeParse({ ...base, firstName: "<b>x</b>" }).success
    ).toBe(false);
  });

  it("keeps the spam fields of the form guard", () => {
    const r = subscribeSchema.safeParse({ ...base, confirm_ref: "bot" });
    expect(r.success && r.data.confirm_ref).toBe("bot");
  });
});
