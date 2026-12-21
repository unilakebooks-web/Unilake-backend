// Advertising email on the test branch with a fake sender: newsletter signups join the audience only after the
// confirm, segments, a campaign sent with a tracked link and the plain text part, clicks, results, schedule,
// suppression. Nothing here can mail anyone. The clock is fixed in the past (11:30 IST on 10 Nov 2026).
import "../setup/env.js";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

// Every sweep run does a few extra database round trips (about 350 ms each from India).
vi.setConfig({ testTimeout: 120_000 });

const fakes = vi.hoisted(() => ({ send: vi.fn() }));
vi.mock("../../src/lib/email.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/lib/email.js")>()),
  sendEmail: fakes.send,
  isRecipientAllowed: () => true,
  devAllowedRecipients: () => null,
}));

import { prisma } from "../../src/lib/prisma.js";
import {
  cancelBroadcast,
  claimBroadcastBatch,
  getAllSegmentCounts,
  resolveAudience,
  resolveSegment,
  startBroadcast,
  startDueScheduledBroadcasts,
  sweepBroadcasts,
  previewBroadcast,
} from "../../src/services/broadcast.service.js";
import { getWaitingReason } from "../../src/services/broadcastWaiting.service.js";
import {
  getBroadcastAudience,
  createCampaign,
  duplicateBroadcast,
  getBroadcastStats,
  scheduleBroadcast,
  updateCampaign,
} from "../../src/services/campaign.service.js";
import { applyUnsubscribe } from "../../src/services/emailOptOut.service.js";
import {
  sendMissingConfirmations,
  confirmSubscription,
  describeConfirmation,
  subscribeToNewsletter,
} from "../../src/services/newsletter.service.js";
import { suppressAddresses } from "../../src/services/resendEvent.service.js";
import { resolveClick } from "../../src/services/emailClick.service.js";
import { getReminderSettings } from "../../src/services/reminderSettings.service.js";
import { currentBirthMonthName } from "../../src/utils/birthMonth.js";
import type { OrderStatus } from "../../src/generated/prisma/client.js";

const MARK = "__vitest_advertising__";
const DOMAIN = "@vitest-advertising.test";
const NOW = new Date("2026-11-10T06:00:00.000Z");
const H = 60 * 60 * 1000;
const ago = (hours: number) => new Date(NOW.getTime() - hours * H);
const ADMIN = { id: "vta-admin", email: `Admin${DOMAIN}` };

let comicId = "";
let otherComicId = "";
let seq = 0;
const addr = (label = "u") => `${label}-${++seq}${DOMAIN}`;
const mine = (emails: string[]) => emails.filter((e) => e.endsWith(DOMAIN));

async function cleanupRows() {
  await prisma.broadcast.deleteMany({
    where: { createdByEmail: { endsWith: DOMAIN } },
  });
  await prisma.emailUnsubscribeToken.deleteMany({
    where: { email: { endsWith: DOMAIN } },
  });
  await prisma.emailOptOut.deleteMany({
    where: { email: { endsWith: DOMAIN } },
  });
  await prisma.newsletterSubscriber.deleteMany({
    where: { email: { endsWith: DOMAIN } },
  });
  await prisma.order.deleteMany({
    where: { orderSession: { comic: { title: { startsWith: MARK } } } },
  });
  await prisma.orderSession.deleteMany({
    where: { comic: { title: { startsWith: MARK } } },
  });
  await prisma.marketingConsent.deleteMany({
    where: { email: { endsWith: DOMAIN } },
  });
  await prisma.user.deleteMany({
    where: {
      OR: [{ email: { endsWith: DOMAIN } }, { id: { startsWith: "vta-" } }],
    },
  });
  await prisma.senderSetting.deleteMany({});
  // The day's confirmation mail counter is shared budget state: leave none behind.
  await prisma.systemConfig.deleteMany({
    where: { key: { startsWith: "newsletter_confirm_count:" } },
  });
}

async function settings() {
  const data = {
    dailyBudget: 100,
    reminderReserve: 10,
    perRunLimit: 50,
    windowStartHour: 9,
    windowEndHour: 20,
  };
  await prisma.reminderSetting.upsert({
    where: { id: "singleton" },
    create: { id: "singleton", ...data },
    update: data,
  });
}

type UserSpec = {
  consent?: boolean;
  order?: OrderStatus;
  comic?: string;
  birthMonth?: string;
  unpaidSession?: boolean;
};
async function makeUser(spec: UserSpec = {}) {
  const email = addr();
  const id = `vta-${seq}`;
  await prisma.user.create({
    data: { id, name: "Test", email, role: "USER", emailVerified: true },
  });
  if (spec.consent) {
    await prisma.marketingConsent.create({
      data: {
        userId: id,
        email,
        optedInAt: ago(100),
        wordingVersion: "v1",
        source: "checkout",
      },
    });
  }
  const sessionData = (status: "PAID_PAGES_READY" | "CREATED") => ({
    comicId: spec.comic ?? comicId,
    userId: id,
    status,
    expiresAt: ago(-1000),
    notificationEmail: email,
    birthMonth: spec.birthMonth ?? null,
  });
  if (spec.order) {
    const session = await prisma.orderSession.create({
      data: sessionData("PAID_PAGES_READY"),
    });
    await prisma.order.create({
      data: {
        orderSessionId: session.id,
        amount: "599.00",
        currency: "INR",
        countryCode: "IN",
        coverType: "SOFTCOVER",
        status: spec.order,
      },
    });
  }
  if (spec.unpaidSession || spec.birthMonth) {
    await prisma.orderSession.create({ data: sessionData("CREATED") });
  }
  return { id, email };
}

async function subscriber(
  status: "PENDING" | "CONFIRMED" | "UNSUBSCRIBED" | "SUPPRESSED"
) {
  const email = addr("sub");
  await prisma.newsletterSubscriber.create({
    data: {
      email,
      status,
      sourcePage: "test",
      wordingVersion: "newsletter-v1",
    },
  });
  return email;
}

const blocks = [
  { type: "heading", text: "Big news" },
  { type: "paragraph", text: "Hello there" },
  { type: "button", text: "See the books", url: "https://example.test/books" },
] as never;

async function campaign(over: object = {}) {
  return createCampaign(
    { subject: "Diwali offer", blocks, ...over } as never,
    ADMIN
  );
}

async function startFor(b: { id: string }, emails: string[]) {
  const row = await prisma.broadcast.findUniqueOrThrow({ where: { id: b.id } });
  const every = await (
    await import("../../src/services/broadcast.service.js")
  ).resolveBroadcastRecipients(row);
  await startBroadcast(b.id, every.length);
  await prisma.broadcastRecipient.deleteMany({
    where: { broadcastId: b.id, email: { notIn: emails } },
  });
}

beforeAll(async () => {
  await cleanupRows();
  await prisma.comic.deleteMany({ where: { title: { startsWith: MARK } } });
  comicId = (
    await prisma.comic.create({
      data: {
        title: `${MARK} A`,
        pageCount: 1,
        freePreviewPages: 1,
        status: "UNPUBLISHED",
      },
    })
  ).id;
  otherComicId = (
    await prisma.comic.create({
      data: {
        title: `${MARK} B`,
        pageCount: 1,
        freePreviewPages: 1,
        status: "UNPUBLISHED",
      },
    })
  ).id;
});
beforeEach(async () => {
  fakes.send
    .mockReset()
    .mockImplementation(async () => ({ messageId: `m-${++seq}` }));
  await cleanupRows();
  await settings();
});
afterAll(async () => {
  await cleanupRows();
  await prisma.comic.deleteMany({ where: { title: { startsWith: MARK } } });
  await prisma.$disconnect();
});

describe("newsletter signup", () => {
  it("joins the audience only after the confirm, with the consent evidence", async () => {
    const email = addr("new");
    await subscribeToNewsletter(
      { email, firstName: "Asha", ageBand: "3-5", sourcePage: "blog" } as never,
      NOW
    );
    expect(mine(await resolveAudience("OPTED_IN_ONLY"))).not.toContain(email);

    const mail = fakes.send.mock.calls[0]![0];
    expect(mail.to).toBe(email);
    expect(mail.from).toBeUndefined(); // the order sender
    const token = decodeURIComponent(/t=([^\s"&]+)/.exec(mail.text)![1]!);

    expect(await describeConfirmation(token, NOW)).toEqual({ state: "READY" });
    expect(mine(await resolveAudience("OPTED_IN_ONLY"))).not.toContain(email);

    await confirmSubscription(token, new Date(NOW.getTime() + H));
    const row = await prisma.newsletterSubscriber.findUniqueOrThrow({
      where: { email },
    });
    expect(row).toMatchObject({
      status: "CONFIRMED",
      sourcePage: "blog",
      wordingVersion: "newsletter-v1",
    });
    expect(row.consentedAt).toEqual(new Date(NOW.getTime() + H));
    expect(mine(await resolveAudience("OPTED_IN_ONLY"))).toContain(email);
    // The link is used up by the confirm.
    expect(await describeConfirmation(token, NOW)).toEqual({
      state: "NOT_FOUND",
    });
    expect(row.confirmTokenHash).toBeNull();
  });

  it("an unconfirmed signup past 7 days cannot be confirmed and is deleted by the sweep", async () => {
    const email = addr("old");
    await subscribeToNewsletter({ email, sourcePage: "blog" } as never, NOW);
    const token = decodeURIComponent(
      /t=([^\s"&]+)/.exec(fakes.send.mock.calls[0]![0].text)![1]!
    );
    const later = new Date(NOW.getTime() + 8 * 24 * H);
    await expect(confirmSubscription(token, later)).rejects.toMatchObject({
      statusCode: 404,
    });
    await sweepBroadcasts(later); // housekeeping runs first, whatever the window
    expect(
      await prisma.newsletterSubscriber.findUnique({ where: { email } })
    ).toBeNull();
  });

  it("pending, unsubscribed and suppressed signups, and opted-out confirmed ones, are never in an audience", async () => {
    const ok = await subscriber("CONFIRMED");
    const gone = await subscriber("CONFIRMED");
    await prisma.emailOptOut.create({ data: { email: gone } });
    const others = [
      await subscriber("PENDING"),
      await subscriber("UNSUBSCRIBED"),
      await subscriber("SUPPRESSED"),
    ];
    const got = mine(await resolveAudience("OPTED_IN_ONLY"));
    expect(got).toContain(ok);
    for (const e of [gone, ...others]) expect(got).not.toContain(e);
  });

  it("confirming again after a bounce or an unsubscribe puts the address back; an earlier opt-out is cleared", async () => {
    const email = await subscriber("CONFIRMED");
    await suppressAddresses([email], "HARD_BOUNCE");
    expect(
      (await prisma.emailOptOut.findUniqueOrThrow({ where: { email } })).reason
    ).toBe("HARD_BOUNCE");
    expect(
      (
        await prisma.newsletterSubscriber.findUniqueOrThrow({
          where: { email },
        })
      ).status
    ).toBe("SUPPRESSED");
    expect(mine(await resolveAudience("OPTED_IN_ONLY"))).not.toContain(email);

    // A hard bounce is final for the signup form: no mail, nothing new stored, the same answer.
    await subscribeToNewsletter({ email, sourcePage: "blog" } as never, NOW);
    expect(fakes.send).not.toHaveBeenCalled();
    expect(mine(await resolveAudience("OPTED_IN_ONLY"))).not.toContain(email);

    // Someone who unsubscribed may come back by confirming again.
    const back = await subscriber("CONFIRMED");
    await prisma.emailOptOut.create({ data: { email: back } });
    await prisma.newsletterSubscriber.update({
      where: { email: back },
      data: { status: "UNSUBSCRIBED" },
    });
    await subscribeToNewsletter(
      { email: back, sourcePage: "blog" } as never,
      NOW
    );
    const token = decodeURIComponent(
      /t=([^\s"&]+)/.exec(fakes.send.mock.calls[0]![0].text)![1]!
    );
    await confirmSubscription(token, NOW);
    expect(
      await prisma.emailOptOut.findUnique({ where: { email: back } })
    ).toBeNull();
    expect(mine(await resolveAudience("OPTED_IN_ONLY"))).toContain(back);
  });

  it("a suppression keeps an earlier unsubscribe record and withdraws the checkout consent", async () => {
    const u = await makeUser({ consent: true });
    await prisma.emailOptOut.create({ data: { email: u.email } });
    await suppressAddresses([u.email], "COMPLAINT");
    expect(
      (
        await prisma.emailOptOut.findUniqueOrThrow({
          where: { email: u.email },
        })
      ).reason
    ).toBeNull();
    expect(
      (
        await prisma.marketingConsent.findUniqueOrThrow({
          where: { userId: u.id },
        })
      ).withdrawnAt
    ).not.toBeNull();
  });
});

describe("segments", () => {
  it("CONFIRMED_SUBSCRIBERS and CUSTOMERS", async () => {
    const sub = await subscriber("CONFIRMED");
    await subscriber("PENDING");
    const ticked = await makeUser({ consent: true });
    const paid = await makeUser({ order: "DELIVERED" });
    const cancelled = await makeUser({ order: "CANCELLED" });
    expect(mine(await resolveSegment("CONFIRMED_SUBSCRIBERS", null))).toEqual([
      sub,
    ]);
    expect(mine(await resolveSegment("CUSTOMERS", null))).toEqual([paid.email]);
    expect(mine(await resolveSegment("CUSTOMERS", null))).not.toContain(
      cancelled.email
    );
    expect(mine(await resolveSegment("CUSTOMERS", null))).not.toContain(
      ticked.email
    );
  });

  it("BOUGHT_COMIC only for the chosen comic", async () => {
    const a = await makeUser({ order: "PAID", comic: comicId });
    await makeUser({ order: "PAID", comic: otherComicId });
    expect(mine(await resolveSegment("BOUGHT_COMIC", comicId))).toEqual([
      a.email,
    ]);
    expect(await resolveSegment("BOUGHT_COMIC", null)).toEqual([]);
  });

  it("PREVIEW_NOT_PAID: opted in, a preview, no paid order", async () => {
    const yes = await makeUser({ consent: true, unpaidSession: true });
    await makeUser({ consent: false, unpaidSession: true });
    const bought = await makeUser({
      consent: true,
      unpaidSession: true,
      order: "PAID",
    });
    await makeUser({ consent: true });
    const got = mine(await resolveSegment("PREVIEW_NOT_PAID", null));
    expect(got).toEqual([yes.email]);
    expect(got).not.toContain(bought.email);
  });

  it("BIRTH_MONTH: opted in, birth month is this month in India; a bounced address is left out", async () => {
    const month = currentBirthMonthName(NOW);
    const other = month === "March" ? "April" : "March";
    const yes = await makeUser({ consent: true, birthMonth: month });
    await makeUser({ consent: true, birthMonth: other });
    await makeUser({ consent: false, birthMonth: month });
    const bounced = await makeUser({ consent: true, birthMonth: month });
    await prisma.emailOptOut.create({
      data: { email: bounced.email, reason: "HARD_BOUNCE" },
    });
    expect(mine(await resolveSegment("BIRTH_MONTH", null, NOW))).toEqual([
      yes.email,
    ]);
  });

  it("a campaign with a segment fixes the audience from it and is snapshotted at Send", async () => {
    const paid = await makeUser({ order: "PAID" });
    const b = await campaign({ segment: "CUSTOMERS" });
    expect(b.audience).toBe("OPTED_IN_AND_CUSTOMERS");
    await startFor(b, [paid.email]);
    const rows = await prisma.broadcastRecipient.findMany({
      where: { broadcastId: b.id },
    });
    expect(rows.map((r) => r.email)).toEqual([paid.email]);
  });
});

describe("sending a campaign", () => {
  it("uses the news sender, a plain text part, a tracked link and the footer; counts clicks; reports results", async () => {
    const sub = await subscriber("CONFIRMED");
    const b = await campaign();
    await startFor(b, [sub]);
    await sweepBroadcasts(NOW);

    expect(fakes.send).toHaveBeenCalledTimes(1);
    const call = fakes.send.mock.calls[0]![0];
    expect(call.to).toBe(sub);
    expect(call.from).toBe("UniLake Kids <hello@news.unilakekids.com>");
    expect(call.text).toContain("BIG NEWS");
    expect(call.text).toContain("Unsubscribe:");
    expect(call.html).toContain("971, Babulal Karkhana");
    expect(call.html).toContain("because you signed up to hear from Unilake");
    expect(call.headers["List-Unsubscribe-Post"]).toBe(
      "List-Unsubscribe=One-Click"
    );
    const link = /\/api\/public\/email\/click\/([A-Za-z0-9_-]+)/.exec(
      call.html
    );
    expect(link).not.toBeNull();

    const target = await resolveClick(link![1]!, true);
    expect(target).toBe("https://example.test/books");
    await resolveClick(link![1]!, true);

    const rec = await prisma.broadcastRecipient.findFirstOrThrow({
      where: { broadcastId: b.id, email: sub },
    });
    expect(rec.clickCount).toBe(2);
    expect(rec.firstClickedAt).not.toBeNull();
    await prisma.broadcastRecipient.update({
      where: { id: rec.id },
      data: { deliveryStatus: "DELIVERED" },
    });

    const stats = await getBroadcastStats(b.id);
    expect(stats).toMatchObject({
      recipientCount: 1,
      queued: 0,
      sent: 1,
      delivered: 1,
      bounced: 0,
      complained: 0,
      failed: 0,
      clicks: 2,
      uniqueClickers: 1,
      opensTracked: false,
    });
    expect(stats.links).toEqual([
      { url: "https://example.test/books", clicks: 2 },
    ]);
    // An erasure deletes the recipient rows of an address: the tracked links and clicks go with them.
    expect(
      await prisma.emailLink.count({ where: { recipientId: rec.id } })
    ).toBe(1);
    await prisma.broadcastRecipient.deleteMany({ where: { id: rec.id } });
    expect(
      await prisma.emailLink.count({ where: { recipientId: rec.id } })
    ).toBe(0);
  }, 120_000);

  it("uses the sender an admin saved, and the same sender in the test send", async () => {
    await prisma.senderSetting.create({
      data: {
        id: "singleton",
        fromAddress: "offers@news.unilakekids.com",
        fromName: "Offers",
      },
    });
    const sub = await subscriber("CONFIRMED");
    const b = await campaign();
    await startFor(b, [sub]);
    await sweepBroadcasts(NOW);
    expect(fakes.send.mock.calls[0]![0].from).toBe(
      "Offers <offers@news.unilakekids.com>"
    );
    const preview = await previewBroadcast(b.id);
    expect(preview).toMatchObject({
      fromAddress: "offers@news.unilakekids.com",
      fromName: "Offers",
    });
    expect(preview.html).toContain("https://example.test/books"); // another site: left as typed
    expect(preview.html).not.toContain("/email/click/");
    expect(preview.text).toContain("BIG NEWS");
  }, 120_000);

  it("counts unsubscribed after this mail, and a hard bounce is not counted as an unsubscribe", async () => {
    const a = await subscriber("CONFIRMED");
    const c = await subscriber("CONFIRMED");
    const b = await campaign();
    await startFor(b, [a, c]);
    await sweepBroadcasts(NOW);
    await prisma.emailOptOut.create({
      data: { email: a, createdAt: new Date(Date.now() + 60_000) },
    });
    await prisma.emailOptOut.create({
      data: {
        email: c,
        reason: "HARD_BOUNCE",
        createdAt: new Date(Date.now() + 60_000),
      },
    });
    expect((await getBroadcastStats(b.id)).unsubscribedAfter).toBe(1);
  });

  it("an older broadcast without blocks still goes out as before (old template, no tracked links)", async () => {
    const { createBroadcast } =
      await import("../../src/services/broadcast.service.js");
    const sub = await subscriber("CONFIRMED");
    const old = await createBroadcast(
      {
        subject: "Old",
        heading: "Hi",
        message: "Text",
        buttonText: "Go",
        buttonUrl: "https://example.test/x",
      } as never,
      ADMIN
    );
    await startFor(old, [sub]);
    await sweepBroadcasts(NOW);
    const call = fakes.send.mock.calls[0]![0];
    expect(call.html).toContain('href="https://example.test/x"');
    expect(call.html).not.toContain("/email/click/");
    expect(
      await prisma.emailLink.count({ where: { broadcastId: old.id } })
    ).toBe(0);
  });

  it("the claim keeps a confirmed signup who earlier unticked the checkout box", async () => {
    const u = await makeUser({ consent: true });
    await prisma.marketingConsent.update({
      where: { userId: u.id },
      data: { withdrawnAt: ago(5) },
    });
    await prisma.newsletterSubscriber.create({
      data: {
        email: u.email,
        status: "CONFIRMED",
        consentedAt: NOW,
        sourcePage: "t",
        wordingVersion: "newsletter-v1",
      },
    });
    const b = await campaign();
    await startFor(b, [u.email]);
    const claims = await claimBroadcastBatch(await getReminderSettings(), NOW);
    expect(mine(claims.map((c) => c.email))).toEqual([u.email]);
  });
});

describe("edit, duplicate, schedule, cancel", () => {
  it("edits blocks and the segment of a draft, and refuses once started", async () => {
    const sub = await subscriber("CONFIRMED");
    const b = await campaign();
    const edited = await updateCampaign(b.id, {
      segment: "CONFIRMED_SUBSCRIBERS",
      preheader: "Short",
    } as never);
    expect(edited).toMatchObject({
      segment: "CONFIRMED_SUBSCRIBERS",
      preheader: "Short",
      slug: b.slug,
    });
    await startFor(b, [sub]);
    await expect(
      updateCampaign(b.id, { preheader: "x" } as never)
    ).rejects.toMatchObject({ statusCode: 409 });
  });

  it("duplicates a draft with a new slug and no schedule", async () => {
    const b = await campaign({
      headerImageUrl: "https://img.example.test/h.jpg",
    });
    const copy = await duplicateBroadcast(b.id, ADMIN);
    expect(copy).toMatchObject({
      status: "DRAFT",
      subject: b.subject,
      headerImageUrl: b.headerImageUrl,
      scheduledAt: null,
    });
    expect(copy.id).not.toBe(b.id);
    expect(copy.slug).not.toBe(b.slug);
  });

  it("scheduled: starts only when due and inside the window, takes the recipients then, and can be cancelled", async () => {
    const early = await subscriber("CONFIRMED");
    const b = await campaign({ segment: "CONFIRMED_SUBSCRIBERS" });
    const at = new Date("2026-11-11T05:00:00Z"); // 10:30 IST the next day
    const count = (await resolveSegment("CONFIRMED_SUBSCRIBERS", null)).length;
    const scheduled = await scheduleBroadcast(b.id, at, count, NOW);
    expect(scheduled).toMatchObject({
      status: "SCHEDULED",
      scheduledAt: at,
      recipientCount: 0,
    });
    expect(
      await prisma.broadcastRecipient.count({ where: { broadcastId: b.id } })
    ).toBe(0);

    const settingsRow = await getReminderSettings();
    expect(
      await startDueScheduledBroadcasts(
        new Date("2026-11-11T04:00:00Z"),
        settingsRow
      )
    ).toBe(0);

    const lateJoiner = await subscriber("CONFIRMED");
    await prisma.emailOptOut.create({ data: { email: early } }); // unsubscribed before the start
    expect(
      await startDueScheduledBroadcasts(
        new Date("2026-11-11T05:01:00Z"),
        settingsRow
      )
    ).toBe(1);
    const rows = await prisma.broadcastRecipient.findMany({
      where: { broadcastId: b.id },
    });
    expect(mine(rows.map((r) => r.email))).toContain(lateJoiner);
    expect(mine(rows.map((r) => r.email))).not.toContain(early);
    expect(
      (await prisma.broadcast.findUniqueOrThrow({ where: { id: b.id } })).status
    ).toBe("SENDING");

    const b2 = await campaign({ segment: "CONFIRMED_SUBSCRIBERS" });
    await scheduleBroadcast(
      b2.id,
      at,
      (await resolveSegment("CONFIRMED_SUBSCRIBERS", null)).length,
      NOW
    );
    expect((await cancelBroadcast(b2.id)).status).toBe("CANCELLED");
    expect(
      await startDueScheduledBroadcasts(
        new Date("2026-11-11T05:01:00Z"),
        settingsRow
      )
    ).toBe(0);
  });

  it("refuses a time outside the window, a changed count, and an empty audience; a day-late schedule is cancelled, not sent", async () => {
    await subscriber("CONFIRMED");
    const b = await campaign({ segment: "CONFIRMED_SUBSCRIBERS" });
    const count = (await resolveSegment("CONFIRMED_SUBSCRIBERS", null)).length;
    await expect(
      scheduleBroadcast(b.id, new Date("2026-11-11T17:00:00Z"), count, NOW)
    ).rejects.toMatchObject({ statusCode: 400 });
    await expect(
      scheduleBroadcast(b.id, new Date("2026-11-11T05:00:00Z"), count + 1, NOW)
    ).rejects.toMatchObject({ statusCode: 409 });
    await scheduleBroadcast(b.id, new Date("2026-11-11T05:00:00Z"), count, NOW);
    const settingsRow = await getReminderSettings();
    expect(
      await startDueScheduledBroadcasts(
        new Date("2026-11-13T05:00:00Z"),
        settingsRow
      )
    ).toBe(0);
    expect(
      (await prisma.broadcast.findUniqueOrThrow({ where: { id: b.id } })).status
    ).toBe("CANCELLED");
  });
});

describe("signup mail budget and link safety", () => {
  const tokenOf = (call: number) =>
    decodeURIComponent(
      /t=([^\s"&]+)/.exec(fakes.send.mock.calls[call]![0].text)![1]!
    );

  it("with no spare budget the signup is stored and the sweep mails the missing confirmation later, oldest first", async () => {
    await prisma.reminderSetting.update({
      where: { id: "singleton" },
      data: { dailyBudget: 10, reminderReserve: 10 },
    });
    const a = addr("late");
    const b = addr("later");
    await subscribeToNewsletter({ email: a, sourcePage: "blog" } as never, NOW);
    await subscribeToNewsletter(
      { email: b, sourcePage: "blog" } as never,
      new Date(NOW.getTime() + 1000)
    );
    expect(fakes.send).not.toHaveBeenCalled();
    const row = await prisma.newsletterSubscriber.findUniqueOrThrow({
      where: { email: a },
    });
    expect(row).toMatchObject({
      status: "PENDING",
      confirmSentAt: null,
      confirmTokenHash: null,
    });

    await settings(); // budget 100, reserve 10
    expect(await sendMissingConfirmations(NOW)).toBe(2);
    expect(fakes.send.mock.calls.map((c) => c[0].to)).toEqual([a, b]);
    await confirmSubscription(tokenOf(0), NOW);
    expect(mine(await resolveAudience("OPTED_IN_ONLY"))).toContain(a);
  });

  it("a later signup does not replace a pending link or its details until a new mail has gone; reminders' reserve is kept", async () => {
    const email = addr("again");
    await subscribeToNewsletter(
      { email, sourcePage: "first-page", firstName: "Asha" } as never,
      NOW
    );
    const first = tokenOf(0);
    const later = new Date(NOW.getTime() + 30 * 60_000);
    await prisma.reminderSetting.update({
      where: { id: "singleton" },
      data: { dailyBudget: 10, reminderReserve: 10 },
    });
    await subscribeToNewsletter(
      { email, sourcePage: "second-page", firstName: "Other" } as never,
      later
    );
    const row = await prisma.newsletterSubscriber.findUniqueOrThrow({
      where: { email },
    });
    expect(row).toMatchObject({ sourcePage: "first-page", firstName: "Asha" });
    expect(fakes.send).toHaveBeenCalledTimes(1);
    expect(await describeConfirmation(first, later)).toEqual({
      state: "READY",
    });
  });

  it("an unsubscribe voids the pending link: reusing it is not found and the address stays out", async () => {
    const email = addr("unsub");
    await subscribeToNewsletter({ email, sourcePage: "blog" } as never, NOW);
    const token = tokenOf(0);
    await prisma.emailUnsubscribeToken.create({
      data: { token: "U".repeat(32), email, scope: "GLOBAL" },
    });
    await applyUnsubscribe("U".repeat(32));
    expect(await describeConfirmation(token, NOW)).toEqual({
      state: "NOT_FOUND",
    });
    await expect(confirmSubscription(token, NOW)).rejects.toMatchObject({
      statusCode: 404,
    });
    expect(mine(await resolveAudience("OPTED_IN_ONLY"))).not.toContain(email);
    expect(
      await prisma.emailOptOut.findUnique({ where: { email } })
    ).not.toBeNull();
  });
});

describe("automatic cancellation reasons", () => {
  const at = new Date("2026-11-11T05:00:00Z");

  it("cancels with a reason when the audience grew by more than 25 percent since it was approved", async () => {
    for (let i = 0; i < 4; i++) await subscriber("CONFIRMED");
    const b = await campaign({ segment: "CONFIRMED_SUBSCRIBERS" });
    const count = (await resolveSegment("CONFIRMED_SUBSCRIBERS", null)).length;
    await scheduleBroadcast(b.id, at, count, NOW);
    expect(
      (await prisma.broadcast.findUniqueOrThrow({ where: { id: b.id } }))
        .approvedCount
    ).toBe(count);
    for (let i = 0; i < count; i++) await subscriber("CONFIRMED");
    expect(
      await startDueScheduledBroadcasts(
        new Date("2026-11-11T05:01:00Z"),
        await getReminderSettings()
      )
    ).toBe(0);
    const row = await prisma.broadcast.findUniqueOrThrow({
      where: { id: b.id },
    });
    expect(row.status).toBe("CANCELLED");
    expect(row.cancelReason).toMatch(/audience grew from \d+ to \d+ people/);
  });

  it("starts when the audience grew by less than 25 percent", async () => {
    for (let i = 0; i < 8; i++) await subscriber("CONFIRMED");
    const b = await campaign({ segment: "CONFIRMED_SUBSCRIBERS" });
    const count = (await resolveSegment("CONFIRMED_SUBSCRIBERS", null)).length;
    await scheduleBroadcast(b.id, at, count, NOW);
    await subscriber("CONFIRMED");
    expect(
      await startDueScheduledBroadcasts(
        new Date("2026-11-11T05:01:00Z"),
        await getReminderSettings()
      )
    ).toBe(1);
  });

  it("gives a reason for a late one, an empty one and one too large for the daily limit", async () => {
    const settingsRow = await getReminderSettings();
    const late = await campaign({ segment: "CONFIRMED_SUBSCRIBERS" });
    await subscriber("CONFIRMED");
    await scheduleBroadcast(
      late.id,
      at,
      (await resolveSegment("CONFIRMED_SUBSCRIBERS", null)).length,
      NOW
    );
    await startDueScheduledBroadcasts(
      new Date("2026-11-13T05:00:00Z"),
      settingsRow
    );
    expect(
      (await prisma.broadcast.findUniqueOrThrow({ where: { id: late.id } }))
        .cancelReason
    ).toMatch(/more than a day/);

    const empty = await campaign({ segment: "CONFIRMED_SUBSCRIBERS" });
    await scheduleBroadcast(
      empty.id,
      at,
      (await resolveSegment("CONFIRMED_SUBSCRIBERS", null)).length,
      NOW
    );
    await prisma.newsletterSubscriber.deleteMany({
      where: { email: { endsWith: DOMAIN } },
    });
    await prisma.broadcast.updateMany({
      where: { id: empty.id },
      data: { approvedCount: null },
    });
    const remaining = (await resolveSegment("CONFIRMED_SUBSCRIBERS", null))
      .length;
    await startDueScheduledBroadcasts(
      new Date("2026-11-11T05:01:00Z"),
      settingsRow
    );
    const emptyRow = await prisma.broadcast.findUniqueOrThrow({
      where: { id: empty.id },
    });
    if (remaining === 0) expect(emptyRow.cancelReason).toMatch(/nobody left/);

    for (let i = 0; i < 12; i++) await subscriber("CONFIRMED");
    const big = await campaign({ segment: "CONFIRMED_SUBSCRIBERS" });
    const count = (await resolveSegment("CONFIRMED_SUBSCRIBERS", null)).length;
    await scheduleBroadcast(big.id, at, count, NOW);
    await prisma.reminderSetting.update({
      where: { id: "singleton" },
      data: { dailyBudget: 11, reminderReserve: 10 },
    });
    await startDueScheduledBroadcasts(
      new Date("2026-11-11T05:01:00Z"),
      await getReminderSettings()
    );
    expect(
      (await prisma.broadcast.findUniqueOrThrow({ where: { id: big.id } }))
        .cancelReason
    ).toMatch(/could not finish within 7 days|no room/);
  }, 120_000);
});

describe("counts, snapshot and waiting reason", () => {
  it("the segment screen's one call gives the same numbers as each segment on its own", async () => {
    await subscriber("CONFIRMED");
    await makeUser({ order: "PAID", comic: comicId });
    await makeUser({ consent: true, unpaidSession: true });
    const all = await getAllSegmentCounts(comicId, NOW);
    for (const seg of [
      "CONFIRMED_SUBSCRIBERS",
      "CUSTOMERS",
      "PREVIEW_NOT_PAID",
      "BIRTH_MONTH",
    ] as const) {
      expect(all.segments[seg]).toBe(
        (await resolveSegment(seg, null, NOW)).length
      );
    }
    expect(all.segments.BOUGHT_COMIC).toBe(
      (await resolveSegment("BOUGHT_COMIC", comicId, NOW)).length
    );
    expect(all.optedInOnly).toBe(
      (await resolveAudience("OPTED_IN_ONLY")).length
    );
    expect(all.optedInAndCustomers).toBe(
      (await resolveAudience("OPTED_IN_AND_CUSTOMERS")).length
    );
    expect(
      (await getAllSegmentCounts(null, NOW)).segments.BOUGHT_COMIC
    ).toBeNull();
  });

  it("a started campaign keeps showing the people it was sent to, not a new count", async () => {
    const a = await subscriber("CONFIRMED");
    const b = await campaign({ segment: "CONFIRMED_SUBSCRIBERS" });
    expect((await getBroadcastAudience(b.id)).source).toBe("LIVE");
    await startFor(b, [a]);
    const saved = (
      await prisma.broadcast.findUniqueOrThrow({ where: { id: b.id } })
    ).recipientCount;
    await subscriber("CONFIRMED");
    expect(await getBroadcastAudience(b.id)).toMatchObject({
      count: saved,
      source: "SNAPSHOT",
      warning: null,
    });
    await cancelBroadcast(b.id);
    expect(await getBroadcastAudience(b.id)).toMatchObject({
      count: saved,
      source: "SNAPSHOT",
    });
  });

  it("says why recipients wait when they got another promotion in the last 24 hours", async () => {
    const held = await subscriber("CONFIRMED");
    const first = await campaign();
    await startFor(first, [held]);
    await prisma.broadcastRecipient.updateMany({
      where: { broadcastId: first.id, email: held },
      data: { status: "SENT", claimedAt: ago(1), sentAt: ago(1) },
    });
    const second = await campaign();
    await startFor(second, [held]);
    await sweepBroadcasts(NOW);
    expect(
      await prisma.broadcastRecipient.count({
        where: { broadcastId: second.id, status: "PENDING" },
      })
    ).toBe(1);
    const reason = await getWaitingReason(second.id, NOW);
    expect(reason).toMatchObject({
      code: "RECENT_PROMOTION",
      pending: 1,
      heldRecently: 1,
    });
    expect(reason!.message).toContain(
      "1 of 1 recipients got another promotion"
    );
    expect(await getWaitingReason(first.id, NOW)).toBeNull();
  });
});

describe("withdrawal after confirmation, and clearing a segment", () => {
  async function confirmedWithUser(consentWithdrawnHoursFromConfirm: number) {
    const u = await makeUser({ consent: true });
    const confirmedAt = ago(10);
    await prisma.newsletterSubscriber.create({
      data: {
        email: u.email,
        status: "CONFIRMED",
        consentedAt: confirmedAt,
        sourcePage: "t",
        wordingVersion: "newsletter-v1",
      },
    });
    await prisma.marketingConsent.update({
      where: { userId: u.id },
      data: {
        withdrawnAt: new Date(
          confirmedAt.getTime() + consentWithdrawnHoursFromConfirm * H
        ),
      },
    });
    return u;
  }

  it("a withdrawal newer than the confirmation keeps the signup out of the audience and the claim", async () => {
    const u = await confirmedWithUser(2);
    expect(mine(await resolveAudience("OPTED_IN_ONLY"))).not.toContain(u.email);
    expect(
      mine(await resolveSegment("CONFIRMED_SUBSCRIBERS", null))
    ).not.toContain(u.email);
    // a snapshot taken before the withdrawal is still dropped at the claim
    const b = await campaign();
    await prisma.broadcast.update({
      where: { id: b.id },
      data: { status: "SENDING", sendStartedAt: NOW, recipientCount: 1 },
    });
    await prisma.broadcastRecipient.create({
      data: { broadcastId: b.id, email: u.email },
    });
    const claims = await claimBroadcastBatch(await getReminderSettings(), NOW);
    expect(mine(claims.map((c) => c.email))).not.toContain(u.email);
    expect(
      await prisma.broadcastRecipient.count({
        where: { broadcastId: b.id, email: u.email },
      })
    ).toBe(0);
  });

  it("a withdrawal older than the confirmation is overridden by it", async () => {
    const u = await confirmedWithUser(-2);
    expect(mine(await resolveAudience("OPTED_IN_ONLY"))).toContain(u.email);
    const b = await campaign();
    await prisma.broadcast.update({
      where: { id: b.id },
      data: { status: "SENDING", sendStartedAt: NOW, recipientCount: 1 },
    });
    await prisma.broadcastRecipient.create({
      data: { broadcastId: b.id, email: u.email },
    });
    const claims = await claimBroadcastBatch(await getReminderSettings(), NOW);
    expect(mine(claims.map((c) => c.email))).toContain(u.email);
  });

  it("clearing the segment of a draft goes back to opted in people only", async () => {
    const b = await campaign({ segment: "CUSTOMERS" });
    expect(b.audience).toBe("OPTED_IN_AND_CUSTOMERS");
    const cleared = await updateCampaign(b.id, { segment: null } as never);
    expect(cleared).toMatchObject({ segment: null, audience: "OPTED_IN_ONLY" });
  });
});
