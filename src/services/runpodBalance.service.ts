// Once an India day, reads the prepaid balance of the image generation account and mails the team (TEAM_ALERT_EMAILS)
// when it is under RUNPOD_LOW_BALANCE_USD. Page generation stops at a zero balance, and nothing else tells us.
// Reads only; it never changes the account. Run by the scheduled sweeps, so it must never throw out of them.
import { prisma } from "../lib/prisma.js";
import { logger } from "../lib/logger.js";
import { config } from "../config/env.js";
import { TEAM_SUMMARY_HOUR } from "../config/teamMail.js";
import { istDayStart, istHour } from "../utils/reminderTime.js";
import { indiaDate } from "./teamMailCount.service.js";
import { notifyTeamLowRunpodBalance } from "./teamMail.service.js";

// The balance endpoint of the RunPod REST API (GET, Bearer key with the billing:read scope, answers
// { balanceAmount, billingMode }). The older GraphQL query (myself { clientBalance }) is announced to be retired in early 2027.
const BALANCE_URL = "https://api.runpod.io/v2/billing/balance";
export const BALANCE_TIMEOUT_MS = 10_000;

const CHECKED_KEY = "runpod_balance_checked_on";
const WARNED_KEY = "runpod_balance_warned_on";
// "yyyy-mm-dd:amount", the reading of the last check, to tell what was spent since.
const LAST_KEY = "runpod_balance_last";
const DAY_MS = 24 * 60 * 60 * 1000;

export type RunpodBalance = { amountUsd: number; prepaid: boolean };

/** Throws on any failure: a timeout, a refused key (401 or 403) or an answer of an unexpected shape. */
export async function readRunpodBalance(): Promise<RunpodBalance> {
  const res = await fetch(BALANCE_URL, {
    method: "GET",
    headers: { Authorization: `Bearer ${config.runpod.apiKey}` },
    signal: AbortSignal.timeout(BALANCE_TIMEOUT_MS),
  });
  if (!res.ok)
    throw new Error(`RunPod balance read answered HTTP ${res.status}`);
  const body = (await res.json()) as {
    balanceAmount?: unknown;
    billingMode?: unknown;
  };
  if (
    typeof body.balanceAmount !== "number" ||
    !Number.isFinite(body.balanceAmount)
  ) {
    throw new Error("RunPod balance read answered without a balance");
  }
  return {
    amountUsd: body.balanceAmount,
    prepaid: body.billingMode !== "POSTPAID",
  };
}

/** True for the one caller that takes this key for today, across instances and restarts. */
export async function claimDay(key: string, today: string): Promise<boolean> {
  const { count } = await prisma.systemConfig.updateMany({
    where: { key, value: { not: today } },
    data: { value: today },
  });
  if (count === 1) return true;
  const created = await prisma.systemConfig.createMany({
    data: [{ key, value: today }],
    skipDuplicates: true,
  });
  return created.count === 1;
}

/** Gives today back, so the next scheduled run reads the balance again (nothing was sent, or the read failed). */
export async function giveBackDay(key: string, today: string): Promise<void> {
  await prisma.systemConfig.deleteMany({ where: { key, value: today } });
}

/** What was spent since the reading of yesterday, or null when there is none or the balance went up (a top up). */
function spentSince(
  last: string | undefined,
  yesterday: string,
  now: number
): number | null {
  const [date, amount] = (last ?? "").split(":");
  const before = Number(amount);
  if (date !== yesterday || !Number.isFinite(before) || before < now)
    return null;
  return before - now;
}

/**
 * The scheduled sweep. Reads the balance once per India day, from 10 am (after the quiet hours), and mails the team
 * once when it is low. The day counts as done only once the balance was read as healthy or the mail went out: a failed
 * read (logged as one error a day, which an alert on errors catches) or a mail that found no room is tried again by the next run.
 * Returns how many mails went out.
 */
export async function checkRunpodBalance(
  now: Date = new Date()
): Promise<number> {
  try {
    if (
      (config.teamAlertEmails ?? []).length === 0 ||
      !config.runpod.apiKey ||
      istHour(now) < TEAM_SUMMARY_HOUR
    ) {
      return 0;
    }
    const dayStart = istDayStart(now);
    const today = indiaDate(dayStart);
    if (!(await claimDay(CHECKED_KEY, today))) return 0;

    let done = false;
    try {
      let balance: RunpodBalance;
      try {
        balance = await readRunpodBalance();
      } catch (err) {
        if (await claimDay(WARNED_KEY, today)) {
          logger.error({ err }, "[Runpod balance] could not read the balance");
        }
        return 0;
      }

      const last = await prisma.systemConfig.findUnique({
        where: { key: LAST_KEY },
        select: { value: true },
      });
      const keepReading = () =>
        prisma.systemConfig.upsert({
          where: { key: LAST_KEY },
          create: { key: LAST_KEY, value: `${today}:${balance.amountUsd}` },
          update: { value: `${today}:${balance.amountUsd}` },
        });
      // An invoiced account has no balance to run out of.
      if (!balance.prepaid || balance.amountUsd >= config.runpod.lowBalanceUsd) {
        done = true;
        await keepReading();
        return 0;
      }

      const yesterday = indiaDate(new Date(dayStart.getTime() - DAY_MS));
      const sent = await notifyTeamLowRunpodBalance(
        balance.amountUsd,
        spentSince(last?.value, yesterday, balance.amountUsd),
        now
      );
      // The reading is kept only with the mail, so a later run still knows what was spent since yesterday.
      if (sent > 0) {
        done = true;
        await keepReading();
      }
      return sent;
    } finally {
      if (!done) await giveBackDay(CHECKED_KEY, today);
    }
  } catch (err) {
    logger.warn({ err }, "[Runpod balance] the check failed");
    return 0;
  }
}
