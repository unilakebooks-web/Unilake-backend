// How many team mails went out in an India day, kept in system_config (one row per day and counter). Apart
// from teamMail.service.ts so that the email budget can read the count without pulling in the senders.
import type { Prisma } from "../generated/prisma/client.js";
import {
  TEAM_ENQUIRY_MAIL_DAILY_CAP,
  TEAM_MAIL_DAILY_CAP,
  TEAM_MAIL_URGENT_EXTRA_SENDS,
} from "../config/teamMail.js";

export const TEAM_MAIL_KEY_PREFIX = "team_mail_count:";
export const TEAM_ENQUIRY_KEY_PREFIX = "team_mail_enquiry_count:";

/** The India date (yyyy-mm-dd) of the day that started at this instant. */
export function indiaDate(dayStart: Date): string {
  return new Date(dayStart.getTime() + 5.5 * 60 * 60 * 1000)
    .toISOString()
    .slice(0, 10);
}

export async function countTeamMail(
  db: Prisma.TransactionClient,
  dayStart: Date
): Promise<number> {
  const row = await db.systemConfig.findUnique({
    where: { key: `${TEAM_MAIL_KEY_PREFIX}${indiaDate(dayStart)}` },
    select: { value: true },
  });
  return Number(row?.value ?? 0);
}

/** Adds to a counter only if it stays within the cap. One statement, so two instances cannot both pass it. */
async function addWithin(
  db: Prisma.TransactionClient,
  key: string,
  mails: number,
  cap: number
) {
  if (mails > cap) return false;
  const changed = await db.$executeRaw`
    INSERT INTO "system_config" ("key", "value", "updatedAt")
    VALUES (${key}, ${String(mails)}, NOW())
    ON CONFLICT ("key") DO UPDATE
    SET "value" = ("system_config"."value"::int + ${mails}::int)::text, "updatedAt" = NOW()
    WHERE "system_config"."value"::int + ${mails}::int <= ${cap}::int`;
  return changed === 1;
}

/**
 * Books the mails before they are sent; false means today's limit is reached and nothing may be sent. An urgent
 * send may go over the daily cap by a few sends (TEAM_MAIL_URGENT_EXTRA_SENDS), never over it by more.
 */
export async function reserveTeamMail(
  db: Prisma.TransactionClient,
  mails: number,
  dayStart: Date,
  kind: "order" | "enquiry" | "summary",
  urgent = false
): Promise<boolean> {
  const date = indiaDate(dayStart);
  if (
    kind === "enquiry" &&
    !(await addWithin(
      db,
      `${TEAM_ENQUIRY_KEY_PREFIX}${date}`,
      mails,
      TEAM_ENQUIRY_MAIL_DAILY_CAP
    ))
  ) {
    return false;
  }
  return addWithin(
    db,
    `${TEAM_MAIL_KEY_PREFIX}${date}`,
    mails,
    TEAM_MAIL_DAILY_CAP + (urgent ? mails * TEAM_MAIL_URGENT_EXTRA_SENDS : 0)
  );
}
