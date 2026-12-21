import { prisma } from "../lib/prisma.js";
import { logger } from "../lib/logger.js";
import { config } from "../config/env.js";
import { verifySvixSignature } from "../lib/svixSignature.js";
import type {
  RecipientDelivery,
  SuppressionReason,
} from "../generated/prisma/client.js";

// ============================================================
// EMAIL PROVIDER EVENTS (Resend webhook)
// ============================================================
//
// Resend tells us what happened to a mail after it was accepted. A hard bounce (the address cannot receive mail)
// or a spam complaint stops promotions to that address at once, stored like an unsubscribe but with a reason; a
// delivered or delayed event only updates the recipient's status for the campaign results. Idempotent: the
// provider's delivery id is stored once in WebhookEvent, like the Razorpay and Shiprocket webhooks.

/** A bad signature or body: answered 400 so the provider does not retry. */
export class ResendWebhookError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ResendWebhookError";
  }
}

export type ResendEventAction =
  | {
      kind: "delivered" | "delayed";
      emailId: string;
      recipients: string[];
    }
  | {
      kind: "suppress";
      reason: SuppressionReason;
      emailId: string;
      recipients: string[];
    }
  | { kind: "ignore" };

const asArray = (value: unknown): string[] =>
  Array.isArray(value)
    ? value.filter((v): v is string => typeof v === "string")
    : typeof value === "string"
      ? [value]
      : [];

/**
 * Turns one provider event into what we do about it. Pure. Only a permanent bounce suppresses: a temporary
 * one ("mailbox full") only delays, and unknown event types are ignored. Addresses come back lowercase.
 */
export function mapResendEvent(payload: unknown): ResendEventAction {
  if (typeof payload !== "object" || payload === null)
    return { kind: "ignore" };
  const { type, data } = payload as { type?: unknown; data?: unknown };
  if (typeof type !== "string" || typeof data !== "object" || data === null) {
    return { kind: "ignore" };
  }
  const d = data as {
    email_id?: unknown;
    to?: unknown;
    bounce?: { type?: unknown };
  };
  const emailId = typeof d.email_id === "string" ? d.email_id : "";
  const recipients = asArray(d.to)
    .map((a) => a.trim().toLowerCase())
    .filter(Boolean);

  switch (type) {
    case "email.delivered":
      return { kind: "delivered", emailId, recipients };
    case "email.delivery_delayed":
      return { kind: "delayed", emailId, recipients };
    case "email.complained":
      return { kind: "suppress", reason: "COMPLAINT", emailId, recipients };
    case "email.bounced": {
      const bounceType =
        typeof d.bounce?.type === "string" ? d.bounce.type.toLowerCase() : "";
      return bounceType === "permanent"
        ? { kind: "suppress", reason: "HARD_BOUNCE", emailId, recipients }
        : { kind: "delayed", emailId, recipients };
    }
    default:
      return { kind: "ignore" };
  }
}

/** A later fact never replaces a stronger one: a complaint after a delivery counts, a delivery after a bounce does not. */
const RANK: Record<RecipientDelivery, number> = {
  DELAYED: 1,
  DELIVERED: 2,
  BOUNCED: 3,
  COMPLAINED: 4,
};

async function recordRecipientStatus(
  emailId: string,
  status: RecipientDelivery
): Promise<void> {
  if (!emailId) return;
  const weaker = (Object.keys(RANK) as RecipientDelivery[]).filter(
    (s) => RANK[s] < RANK[status]
  );
  const now = new Date();
  await prisma.broadcastRecipient.updateMany({
    where: {
      providerMessageId: emailId,
      OR: [{ deliveryStatus: null }, { deliveryStatus: { in: weaker } }],
    },
    data: {
      deliveryStatus: status,
      ...(status === "DELIVERED" ? { deliveredAt: now } : {}),
      ...(status === "BOUNCED" ? { bouncedAt: now } : {}),
      ...(status === "COMPLAINED" ? { complainedAt: now } : {}),
    },
  });
}

/**
 * Stops promotions to these addresses. An address that already unsubscribed on its own keeps that record (it
 * is the older and gentler fact); otherwise the opt-out row is created with the reason. A signup is marked
 * SUPPRESSED, and the checkout consent is withdrawn exactly as an unsubscribe does it.
 */
export async function suppressAddresses(
  addresses: string[],
  reason: SuppressionReason
): Promise<void> {
  const now = new Date();
  for (const email of addresses) {
    await prisma.emailOptOut.upsert({
      where: { email },
      create: { email, reason },
      update: {},
    });
    await prisma.newsletterSubscriber.updateMany({
      where: { email, status: { not: "UNSUBSCRIBED" } },
      data: { status: "SUPPRESSED", suppressionReason: reason },
    });
    const users = await prisma.user.findMany({
      where: { email: { equals: email, mode: "insensitive" } },
      select: { id: true },
    });
    if (users.length > 0) {
      await prisma.marketingConsent.updateMany({
        where: { userId: { in: users.map((u) => u.id) }, withdrawnAt: null },
        data: { withdrawnAt: now },
      });
    }
  }
}

/**
 * Handles one webhook delivery. Throws ResendWebhookError for a bad signature or body (answered 400, the
 * provider does not retry); any other error is transient (answered 500, the provider retries).
 */
export async function handleResendWebhook(
  rawBody: Buffer,
  headers: {
    id: string | undefined;
    timestamp: string | undefined;
    signature: string | undefined;
  }
): Promise<void> {
  const secret = config.resendWebhookSecret;
  if (!secret) throw new ResendWebhookError("Webhook secret not set");
  const body = rawBody.toString("utf8");
  if (!verifySvixSignature({ secret, rawBody: body, ...headers })) {
    throw new ResendWebhookError("Invalid webhook signature");
  }
  let payload: unknown;
  try {
    payload = JSON.parse(body);
  } catch {
    throw new ResendWebhookError("Malformed webhook payload");
  }
  const eventId = headers.id as string;
  const action = mapResendEvent(payload);
  const eventType = String((payload as { type?: unknown })?.type ?? "unknown");

  try {
    await prisma.webhookEvent.create({
      data: {
        source: "resend",
        eventId,
        eventType,
        // No address is stored: the type and the mail id are enough to trace an event.
        payloadJson: {
          type: eventType,
          emailId: action.kind === "ignore" ? null : action.emailId,
        },
      },
    });
  } catch (error) {
    if ((error as { code?: string }).code === "P2002") return; // a retry of an event already handled
    throw error;
  }

  try {
    if (action.kind === "ignore") return;
    if (action.kind === "suppress") {
      await suppressAddresses(action.recipients, action.reason);
      await recordRecipientStatus(
        action.emailId,
        action.reason === "COMPLAINT" ? "COMPLAINED" : "BOUNCED"
      );
      logger.info(
        { reason: action.reason, addresses: action.recipients.length },
        "[Resend] Address suppressed"
      );
      return;
    }
    await recordRecipientStatus(
      action.emailId,
      action.kind === "delivered" ? "DELIVERED" : "DELAYED"
    );
  } catch (error) {
    // Let the provider's retry run it again: the event row is removed so it is not taken for a duplicate.
    await prisma.webhookEvent
      .deleteMany({ where: { source: "resend", eventId } })
      .catch((err) => {
        logger.error(
          { err, eventId },
          "Failed to clean up WebhookEvent row after a Resend event failed"
        );
      });
    throw error;
  }
}
