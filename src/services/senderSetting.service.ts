import { prisma } from "../lib/prisma.js";
import {
  DEFAULT_SENDER,
  VERIFIED_SENDER_DOMAINS,
} from "../config/newsletter.js";
import type { UpdateSenderInput } from "../validators/sender.schema.js";

// The "from" of promotional campaigns. One row, created only when an admin saves it; until then the defaults
// apply, so a fresh database needs no seed. Orders, reminders and the confirmation mail never read this.

const SINGLETON_ID = "singleton";

export type Sender = { fromAddress: string; fromName: string };

export async function getSender(): Promise<Sender> {
  const row = await prisma.senderSetting.findUnique({
    where: { id: SINGLETON_ID },
  });
  return row
    ? { fromAddress: row.fromAddress, fromName: row.fromName }
    : { ...DEFAULT_SENDER };
}

export async function getSenderSettings() {
  const sender = await getSender();
  return {
    ...sender,
    verifiedDomains: VERIFIED_SENDER_DOMAINS,
    isDefault:
      sender.fromAddress === DEFAULT_SENDER.fromAddress &&
      sender.fromName === DEFAULT_SENDER.fromName,
  };
}

export async function updateSenderSettings(data: UpdateSenderInput) {
  await prisma.senderSetting.upsert({
    where: { id: SINGLETON_ID },
    create: { id: SINGLETON_ID, ...data },
    update: data,
  });
  return getSenderSettings();
}

/** The `from` text of a mail: "Name <address>". The name cannot contain quotes or brackets (sender.schema.ts). */
export const formatFrom = (sender: Sender): string =>
  `${sender.fromName} <${sender.fromAddress}>`;
