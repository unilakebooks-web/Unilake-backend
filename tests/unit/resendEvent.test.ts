// The email provider's events: the mapper (pure) and the handler with the database mocked.
import { describe, it, expect, vi, beforeEach } from "vitest";
import { createHmac } from "node:crypto";

const KEY = Buffer.from("a-test-signing-key-of-some-length");
const cfg = vi.hoisted(() => ({
  resendWebhookSecret: undefined as string | undefined,
}));
const db = vi.hoisted(() => ({
  webhookEvent: { create: vi.fn(), deleteMany: vi.fn() },
  broadcastRecipient: { updateMany: vi.fn() },
  emailOptOut: { upsert: vi.fn() },
  newsletterSubscriber: { updateMany: vi.fn() },
  user: { findMany: vi.fn() },
  marketingConsent: { updateMany: vi.fn() },
}));
vi.mock("../../src/lib/prisma.js", () => ({ prisma: db }));
vi.mock("../../src/lib/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock("../../src/config/env.js", () => ({ config: cfg }));

import {
  handleResendWebhook,
  mapResendEvent,
  ResendWebhookError,
} from "../../src/services/resendEvent.service.js";

const event = (type: string, data: Record<string, unknown>) => ({ type, data });

describe("mapResendEvent", () => {
  it("maps a permanent bounce to a hard bounce suppression, addresses lowercase", () => {
    expect(
      mapResendEvent(
        event("email.bounced", {
          email_id: "e1",
          to: ["Maya@Example.com"],
          bounce: { type: "Permanent", subType: "General" },
        })
      )
    ).toEqual({
      kind: "suppress",
      reason: "HARD_BOUNCE",
      emailId: "e1",
      recipients: ["maya@example.com"],
    });
  });

  it("does not suppress on a temporary or unknown bounce", () => {
    for (const type of ["Transient", "Undetermined", undefined]) {
      expect(
        mapResendEvent(
          event("email.bounced", {
            email_id: "e1",
            to: ["a@b.co"],
            bounce: { type },
          })
        ).kind
      ).toBe("delayed");
    }
    expect(
      mapResendEvent(event("email.bounced", { email_id: "e1", to: ["a@b.co"] }))
        .kind
    ).toBe("delayed");
  });

  it("maps a complaint to a suppression", () => {
    expect(
      mapResendEvent(
        event("email.complained", { email_id: "e2", to: ["a@b.co"] })
      )
    ).toMatchObject({ kind: "suppress", reason: "COMPLAINT", emailId: "e2" });
  });

  it("maps delivered and delayed", () => {
    expect(
      mapResendEvent(
        event("email.delivered", { email_id: "e3", to: ["a@b.co"] })
      ).kind
    ).toBe("delivered");
    expect(
      mapResendEvent(
        event("email.delivery_delayed", { email_id: "e3", to: ["a@b.co"] })
      ).kind
    ).toBe("delayed");
  });

  it("ignores other event types and malformed payloads", () => {
    expect(mapResendEvent(event("email.opened", { email_id: "e" })).kind).toBe(
      "ignore"
    );
    expect(mapResendEvent(event("email.sent", { email_id: "e" })).kind).toBe(
      "ignore"
    );
    for (const bad of [
      null,
      "x",
      5,
      {},
      { type: 3 },
      { type: "email.delivered" },
    ]) {
      expect(mapResendEvent(bad).kind).toBe("ignore");
    }
  });

  it("accepts a recipient given as one string and drops non-strings", () => {
    expect(
      mapResendEvent(event("email.delivered", { email_id: "e", to: "A@B.co" }))
    ).toMatchObject({ recipients: ["a@b.co"] });
    expect(
      mapResendEvent(
        event("email.delivered", { email_id: "e", to: [1, null, "c@d.co"] })
      )
    ).toMatchObject({ recipients: ["c@d.co"] });
  });
});

function signed(payload: unknown, id = "msg_1") {
  const body = JSON.stringify(payload);
  const ts = Math.floor(Date.now() / 1000);
  const sig = createHmac("sha256", KEY)
    .update(`${id}.${ts}.${body}`)
    .digest("base64");
  return {
    raw: Buffer.from(body),
    headers: { id, timestamp: String(ts), signature: `v1,${sig}` },
  };
}

describe("handleResendWebhook", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    cfg.resendWebhookSecret = `whsec_${KEY.toString("base64")}`;
    db.user.findMany.mockResolvedValue([]);
  });

  it("refuses a bad signature and a missing secret, and touches nothing", async () => {
    const { raw, headers } = signed(
      event("email.complained", { email_id: "e", to: ["a@b.co"] })
    );
    await expect(
      handleResendWebhook(raw, { ...headers, signature: "v1,AAAA" })
    ).rejects.toBeInstanceOf(ResendWebhookError);
    cfg.resendWebhookSecret = undefined;
    await expect(handleResendWebhook(raw, headers)).rejects.toBeInstanceOf(
      ResendWebhookError
    );
    expect(db.webhookEvent.create).not.toHaveBeenCalled();
    expect(db.emailOptOut.upsert).not.toHaveBeenCalled();
  });

  it("a hard bounce stops the address at once, withdraws the checkout consent and marks the mail", async () => {
    db.user.findMany.mockResolvedValue([{ id: "u1" }]);
    const { raw, headers } = signed(
      event("email.bounced", {
        email_id: "e9",
        to: ["Maya@Example.com"],
        bounce: { type: "Permanent" },
      })
    );
    await handleResendWebhook(raw, headers);
    expect(db.webhookEvent.create.mock.calls[0]![0].data).toMatchObject({
      source: "resend",
      eventId: "msg_1",
      eventType: "email.bounced",
      payloadJson: { type: "email.bounced", emailId: "e9" },
    });
    expect(
      JSON.stringify(db.webhookEvent.create.mock.calls[0]![0])
    ).not.toContain("maya");
    expect(db.emailOptOut.upsert).toHaveBeenCalledWith({
      where: { email: "maya@example.com" },
      create: { email: "maya@example.com", reason: "HARD_BOUNCE" },
      update: {},
    });
    expect(db.newsletterSubscriber.updateMany).toHaveBeenCalledWith({
      where: { email: "maya@example.com", status: { not: "UNSUBSCRIBED" } },
      data: { status: "SUPPRESSED", suppressionReason: "HARD_BOUNCE" },
    });
    expect(
      db.marketingConsent.updateMany.mock.calls[0]![0].where.userId
    ).toEqual({ in: ["u1"] });
    const update = db.broadcastRecipient.updateMany.mock.calls[0]![0];
    expect(update.where.providerMessageId).toBe("e9");
    expect(update.data.deliveryStatus).toBe("BOUNCED");
  });

  it("a delivery only updates the recipient and never suppresses; it cannot replace a stronger status", async () => {
    const { raw, headers } = signed(
      event("email.delivered", { email_id: "e5", to: ["a@b.co"] })
    );
    await handleResendWebhook(raw, headers);
    expect(db.emailOptOut.upsert).not.toHaveBeenCalled();
    const where = db.broadcastRecipient.updateMany.mock.calls[0]![0].where;
    expect(where.OR).toEqual([
      { deliveryStatus: null },
      { deliveryStatus: { in: ["DELAYED"] } },
    ]);
  });

  it("a bounce on a mail that has no campaign row (an order mail) still suppresses promotions to the address", async () => {
    db.broadcastRecipient.updateMany.mockResolvedValue({ count: 0 });
    const { raw, headers } = signed(
      event("email.bounced", {
        email_id: "order-mail-1",
        to: ["Buyer@Example.com"],
        bounce: { type: "Permanent" },
      })
    );
    await handleResendWebhook(raw, headers);
    expect(db.emailOptOut.upsert.mock.calls[0]![0].where.email).toBe(
      "buyer@example.com"
    );
    expect(db.newsletterSubscriber.updateMany).toHaveBeenCalledTimes(1);
  });

  it("a delivery for a mail id we have not stored yet is harmless", async () => {
    db.broadcastRecipient.updateMany.mockResolvedValue({ count: 0 });
    const { raw, headers } = signed(
      event("email.delivered", { email_id: "not-stored-yet", to: ["a@b.co"] })
    );
    await expect(handleResendWebhook(raw, headers)).resolves.toBeUndefined();
    expect(db.emailOptOut.upsert).not.toHaveBeenCalled();
  });

  it("a repeated delivery of the same event does nothing", async () => {
    db.webhookEvent.create.mockRejectedValue({ code: "P2002" });
    const { raw, headers } = signed(
      event("email.complained", { email_id: "e", to: ["a@b.co"] })
    );
    await handleResendWebhook(raw, headers);
    expect(db.emailOptOut.upsert).not.toHaveBeenCalled();
  });

  it("a failure while applying removes the event row so the provider's retry runs again", async () => {
    db.emailOptOut.upsert.mockRejectedValue(new Error("db down"));
    db.webhookEvent.deleteMany.mockResolvedValue({ count: 1 });
    const { raw, headers } = signed(
      event("email.complained", { email_id: "e", to: ["a@b.co"] })
    );
    await expect(handleResendWebhook(raw, headers)).rejects.toThrow("db down");
    expect(db.webhookEvent.deleteMany).toHaveBeenCalledWith({
      where: { source: "resend", eventId: "msg_1" },
    });
  });

  it("an event type we do not use is stored and acknowledged without changes", async () => {
    const { raw, headers } = signed(
      event("email.opened", { email_id: "e", to: ["a@b.co"] })
    );
    await handleResendWebhook(raw, headers);
    expect(db.emailOptOut.upsert).not.toHaveBeenCalled();
    expect(db.broadcastRecipient.updateMany).not.toHaveBeenCalled();
  });
});
