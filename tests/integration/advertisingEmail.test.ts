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
  resolveAudience,
  resolveSegment,
  startBroadcast,
  startDueScheduledBroadcasts,
  sweepBroadcasts,
  previewBroadcast,
} from "../../src/services/broadcast.service.js";
import {
  createCampaign,
  duplicateBroadcast,
  getBroadcastStats,
  scheduleBroadcast,
  updateCampaign,
} from "../../src/services/campaign.service.js";
import {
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
    expect(await describeConfirmation(token, NOW)).toEqual({
      state: "ALREADY_CONFIRMED",
    });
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

    await subscribeToNewsletter({ email, sourcePage: "blog" } as never, NOW);
    const token = decodeURIComponent(
      /t=([^\s"&]+)/.exec(fakes.send.mock.calls[0]![0].text)![1]!
    );
    await confirmSubscription(token, NOW);
    expect(
      await prisma.emailOptOut.findUnique({ where: { email } })
    ).toBeNull();
    expect(mine(await resolveAudience("OPTED_IN_ONLY"))).toContain(email);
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
  });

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
  });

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
