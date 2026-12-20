import { randomInt, randomUUID } from "crypto";
import { Prisma } from "../generated/prisma/client.js";
import type { CoverType } from "../generated/prisma/client.js";
import { prisma } from "../lib/prisma.js";
import { logger } from "../lib/logger.js";
import {
  ConflictError,
  NotFoundError,
  ValidationError,
} from "../utils/errors.js";
import { COUPON_TRANSACTION_OPTIONS } from "../config/coupon.js";
import { ERASED_EMAIL_DOMAIN } from "../config/dataRequests.js";
import { generateCouponCode } from "../utils/couponCode.js";
import { couponShapeIssues, pastDateIssues } from "../utils/couponShape.js";
import type { CouponShape } from "../utils/couponShape.js";
import { reservationCutoff } from "../utils/couponPricing.js";
import type {
  CreateBulkCouponsInput,
  CreateCouponInput,
  ListCouponsQueryInput,
  UpdateCouponInput,
} from "../validators/coupon.schema.js";

// ============================================================
// ADMIN COUPON MANAGEMENT
// ============================================================
//
// Every write that changes an existing coupon takes the coupon's row lock
// (SELECT ... FOR UPDATE) inside a transaction. Checkout takes the same lock
// when it reserves a use, so an admin edit and a checkout can never interleave:
// checkout either sees the old coupon in full or the new one in full, and it
// compares `updatedAt` to notice a change made while it was working.

const COUPON_INCLUDE = {
  comics: { select: { comic: { select: { id: true, title: true } } } },
  restrictedToUser: { select: { id: true, name: true, email: true } },
} satisfies Prisma.CouponInclude;

type CouponRow = Prisma.CouponGetPayload<{ include: typeof COUPON_INCLUDE }>;

// How many times a generated code is retried when it collides with an existing
// one. The longer the code, the rarer a collision; the retries are a safety net.
const CODE_ATTEMPTS = 5;

type Usage = { redeemed: number; reserved: number };

/**
 * Redeemed uses and the reservations still inside the window, per coupon, for
 * the admin list. Lapsed reservations are not counted: they no longer hold a
 * use (see RESERVATION_WINDOW_MINUTES).
 */
async function usageFor(couponIds: string[]): Promise<Map<string, Usage>> {
  const usage = new Map<string, Usage>(
    couponIds.map((id) => [id, { redeemed: 0, reserved: 0 }])
  );
  if (couponIds.length === 0) return usage;

  const [redeemed, reserved] = await Promise.all([
    prisma.couponRedemption.groupBy({
      by: ["couponId"],
      where: { couponId: { in: couponIds }, status: "REDEEMED" },
      _count: { _all: true },
    }),
    prisma.couponRedemption.groupBy({
      by: ["couponId"],
      where: {
        couponId: { in: couponIds },
        status: "RESERVED",
        createdAt: { gt: reservationCutoff(new Date()) },
      },
      _count: { _all: true },
    }),
  ]);

  for (const row of redeemed)
    usage.get(row.couponId)!.redeemed = row._count._all;
  for (const row of reserved)
    usage.get(row.couponId)!.reserved = row._count._all;
  return usage;
}

function toCouponResponse(row: CouponRow, usage: Usage) {
  const { comics, ...rest } = row;
  return {
    ...rest,
    comics: comics.map((entry) => entry.comic),
    usage,
  };
}

/**
 * Makes a search text match literally: Prisma's `contains` passes % and _ to
 * the database as wildcards, so they (and the escape character) are escaped.
 */
const escapeLike = (text: string) => text.replace(/[\\%_]/g, "\\$&");

const toDecimal = (value: number | null | undefined) =>
  value === null || value === undefined ? null : new Prisma.Decimal(value);

/** Locks the coupon row for the rest of the transaction; throws if it is gone. */
async function lockCoupon(tx: Prisma.TransactionClient, id: string) {
  const rows = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM coupons WHERE id = ${id} FOR UPDATE`;
  if (rows.length === 0) throw new NotFoundError("Coupon not found");
}

/**
 * A coupon in a currency must be able to apply somewhere: some country, among
 * the selected ones (or any, when none are selected), has to sell in that
 * currency. Otherwise every customer would be told it does not apply.
 */
async function assertCurrencyFitsCountries(
  db: { country: typeof prisma.country },
  currency: string | null,
  countryCodes: string[]
) {
  if (currency === null) return;
  const rows = await db.country.findMany({
    where: { currencyCode: currency, isActive: true },
    select: { code: true },
  });
  const usingIt = new Set(rows.map((row) => row.code));
  const fits =
    countryCodes.length === 0
      ? usingIt.size > 0
      : countryCodes.some((code) => usingIt.has(code));
  if (fits) return;
  throw new ValidationError(
    countryCodes.length === 0
      ? `No country sells in ${currency}, so this coupon could never apply. Choose a currency that one of your countries uses.`
      : `None of the selected countries sells in ${currency}, so this coupon could never apply. Choose a country that uses it, or change the currency.`
  );
}

/** Every selected country must be a country in the database (active or not). */
async function assertCountriesExist(
  db: { country: typeof prisma.country },
  countryCodes: string[]
) {
  if (countryCodes.length === 0) return;
  const rows = await db.country.findMany({
    where: { code: { in: countryCodes } },
    select: { code: true },
  });
  const known = new Set(rows.map((row) => row.code));
  const unknown = countryCodes.filter((code) => !known.has(code));
  if (unknown.length > 0) {
    throw new ValidationError(
      `Unknown country code: ${unknown.slice(0, 5).join(", ")}`
    );
  }
}

/** The customer and comics a coupon points at must exist. */
async function assertReferencesExist(
  db: Prisma.TransactionClient | typeof prisma,
  restrictedToUserId: string | null,
  comicIds: string[]
) {
  if (restrictedToUserId !== null) {
    const user = await db.user.findUnique({
      where: { id: restrictedToUserId },
      select: { id: true },
    });
    if (!user) throw new ValidationError("The selected customer was not found");
  }
  if (comicIds.length > 0) {
    const found = await db.comic.count({ where: { id: { in: comicIds } } });
    if (found !== new Set(comicIds).size) {
      throw new ValidationError("One or more selected comics were not found");
    }
  }
}

function assertWellFormed(
  shape: CouponShape,
  previous?: { startsAt: Date | null; endsAt: Date | null }
) {
  const issues = [
    ...couponShapeIssues(shape),
    ...pastDateIssues(shape, new Date(), previous),
  ];
  if (issues.length > 0) throw new ValidationError(issues.join(" "));
}

const duplicateCodeError = () =>
  new ConflictError("A coupon with this code already exists");

function randomCode(length?: number) {
  return generateCouponCode((max) => randomInt(max), length);
}

// ============================================================
// CREATE
// ============================================================

export async function createCoupon(data: CreateCouponInput, adminId: string) {
  const allComics = data.allComics;
  const comicIds = allComics ? [] : [...new Set(data.comicIds)];
  const usageLimit =
    data.kind === "SINGLE_USE"
      ? (data.usageLimit ?? 1)
      : (data.usageLimit ?? null);

  // A first-order coupon is used once per customer; an empty limit becomes 1.
  const perCustomerLimit =
    data.firstOrderOnly && data.perCustomerLimit === undefined
      ? 1
      : (data.perCustomerLimit ?? null);

  assertWellFormed({
    kind: data.kind,
    discountType: data.discountType,
    percentOff: data.percentOff ?? null,
    amountOff: data.amountOff ?? null,
    maxDiscount: data.maxDiscount ?? null,
    currency: data.currency ?? null,
    startsAt: data.startsAt ?? null,
    endsAt: data.endsAt ?? null,
    usageLimit,
    perCustomerLimit,
    allComics,
    comicCount: comicIds.length,
    restrictedToUserId: data.restrictedToUserId ?? null,
    showAtCheckout: data.showAtCheckout,
    firstOrderOnly: data.firstOrderOnly,
  });
  await assertReferencesExist(
    prisma,
    data.restrictedToUserId ?? null,
    comicIds
  );
  await assertCountriesExist(prisma, data.countryCodes);
  await assertCurrencyFitsCountries(
    prisma,
    data.currency ?? null,
    data.countryCodes
  );

  // A code the admin typed that is taken is an error; a generated one is retried.
  const attempts = data.code === undefined ? CODE_ATTEMPTS : 1;

  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const row = await prisma.coupon.create({
        data: {
          code: data.code ?? randomCode(data.codeLength),
          name: data.name,
          description: data.description ?? null,
          kind: data.kind,
          discountType: data.discountType,
          percentOff: toDecimal(data.percentOff),
          amountOff: toDecimal(data.amountOff),
          maxDiscount: toDecimal(data.maxDiscount),
          currency: data.currency ?? null,
          startsAt: data.startsAt ?? null,
          endsAt: data.endsAt ?? null,
          usageLimit,
          perCustomerLimit,
          restrictedToUserId: data.restrictedToUserId ?? null,
          allComics,
          comics: { create: comicIds.map((comicId) => ({ comicId })) },
          countryCodes: data.countryCodes,
          coverTypes: data.coverTypes as CoverType[],
          combinable: data.combinable,
          showAtCheckout: data.showAtCheckout,
          firstOrderOnly: data.firstOrderOnly,
          isActive: data.isActive,
          createdById: adminId,
          updatedById: adminId,
        },
        include: COUPON_INCLUDE,
      });

      logger.info({ couponId: row.id, kind: row.kind }, "Coupon created");
      return toCouponResponse(row, { redeemed: 0, reserved: 0 });
    } catch (error: any) {
      if (error.code === "P2002" && attempt < attempts) continue;
      if (error.code === "P2002") throw duplicateCodeError();
      throw error;
    }
  }

  // Unreachable: the loop either returns or throws.
  throw duplicateCodeError();
}

/**
 * Creates several single-use coupons in one go: the same rules and one generated
 * code each. Everything is checked once up front, then the whole batch is written
 * in one transaction of three statements (the coupons, their comic links, a read
 * back), however many codes there are: each round trip to the database costs
 * about 0.35 s, so one create per code would take far too long.
 *
 * The codes are generated and de-duplicated in memory first. If one of them is
 * already taken the insert fails as a whole (nothing is kept) and a fresh batch of
 * codes is tried, as createCoupon retries a single generated code.
 *
 * ⚠️ The rule checks mirror createCoupon; change both together.
 */
export async function createBulkCoupons(
  data: CreateBulkCouponsInput,
  adminId: string
) {
  const allComics = data.allComics;
  const comicIds = allComics ? [] : [...new Set(data.comicIds)];
  // A first-order coupon is used once per customer; an empty limit becomes 1.
  const perCustomerLimit =
    data.firstOrderOnly && data.perCustomerLimit === undefined
      ? 1
      : (data.perCustomerLimit ?? null);

  assertWellFormed({
    kind: "SINGLE_USE",
    discountType: data.discountType,
    percentOff: data.percentOff ?? null,
    amountOff: data.amountOff ?? null,
    maxDiscount: data.maxDiscount ?? null,
    currency: data.currency ?? null,
    startsAt: data.startsAt ?? null,
    endsAt: data.endsAt ?? null,
    usageLimit: 1,
    perCustomerLimit,
    allComics,
    comicCount: comicIds.length,
    restrictedToUserId: null,
    showAtCheckout: false,
    firstOrderOnly: data.firstOrderOnly,
  });
  await assertReferencesExist(prisma, null, comicIds);
  await assertCountriesExist(prisma, data.countryCodes);
  await assertCurrencyFitsCountries(
    prisma,
    data.currency ?? null,
    data.countryCodes
  );

  // One id for every code of this batch, so the admin list can show them as one
  // row and switch them on or off together.
  const batchId = randomUUID();

  for (let attempt = 1; attempt <= CODE_ATTEMPTS; attempt++) {
    const codes = new Set<string>();
    while (codes.size < data.quantity) {
      codes.add(randomCode(data.codeLength));
    }
    const ids = [...codes].map((code) => ({ code, id: randomUUID() }));

    try {
      const rows = await prisma.$transaction(async (tx) => {
        await tx.coupon.createMany({
          data: ids.map(({ code, id }) => ({
            id,
            code,
            name: data.name,
            description: data.description ?? null,
            kind: "SINGLE_USE" as const,
            discountType: data.discountType,
            percentOff: toDecimal(data.percentOff),
            amountOff: toDecimal(data.amountOff),
            maxDiscount: toDecimal(data.maxDiscount),
            currency: data.currency ?? null,
            startsAt: data.startsAt ?? null,
            endsAt: data.endsAt ?? null,
            usageLimit: 1,
            perCustomerLimit,
            restrictedToUserId: null,
            allComics,
            countryCodes: data.countryCodes,
            coverTypes: data.coverTypes as CoverType[],
            combinable: data.combinable,
            showAtCheckout: false,
            firstOrderOnly: data.firstOrderOnly,
            isActive: data.isActive,
            createdById: adminId,
            updatedById: adminId,
            batchId,
          })),
        });
        if (comicIds.length > 0) {
          await tx.couponComic.createMany({
            data: ids.flatMap(({ id }) =>
              comicIds.map((comicId) => ({ couponId: id, comicId }))
            ),
          });
        }
        return tx.coupon.findMany({
          where: { id: { in: ids.map(({ id }) => id) } },
          include: COUPON_INCLUDE,
          orderBy: { code: "asc" },
        });
      }, COUPON_TRANSACTION_OPTIONS);

      logger.info(
        { count: rows.length, createdById: adminId, batchId },
        "Single-use coupons created in bulk"
      );
      return rows.map((row) => toCouponResponse(row, { redeemed: 0, reserved: 0 }));
    } catch (error: any) {
      if (error.code === "P2002" && attempt < CODE_ATTEMPTS) continue;
      if (error.code === "P2002") {
        throw new ConflictError(
          "Could not generate enough unused codes. Try again, or choose a longer code length"
        );
      }
      throw error;
    }
  }

  // Unreachable: the loop either returns or throws.
  throw new ConflictError("Could not generate enough unused codes. Try again");
}

// ============================================================
// UPDATE
// ============================================================

export async function updateCoupon(
  id: string,
  data: UpdateCouponInput,
  adminId: string
) {
  const row = await prisma
    .$transaction(async (tx) => {
      await lockCoupon(tx, id);

      const existing = await tx.coupon.findUniqueOrThrow({
        where: { id },
        include: COUPON_INCLUDE,
      });

      // undefined = leave as is, null = clear.
      const pick = <T>(incoming: T | undefined, current: T): T =>
        incoming === undefined ? current : incoming;

      const discountType = pick(data.discountType, existing.discountType);
      const kind = pick(data.kind, existing.kind);
      const switchedType = discountType !== existing.discountType;

      // Changing the discount type drops the fields that only belong to the old one.
      let percentOff = pick(
        data.percentOff,
        existing.percentOff?.toNumber() ?? null
      );
      let amountOff = pick(
        data.amountOff,
        existing.amountOff?.toNumber() ?? null
      );
      let maxDiscount = pick(
        data.maxDiscount,
        existing.maxDiscount?.toNumber() ?? null
      );
      if (switchedType && discountType === "FIXED") {
        if (data.percentOff === undefined) percentOff = null;
        if (data.maxDiscount === undefined) maxDiscount = null;
      }
      if (
        switchedType &&
        discountType === "PERCENT" &&
        data.amountOff === undefined
      ) {
        amountOff = null;
      }

      const allComics = pick(data.allComics, existing.allComics);
      const comicIds = allComics
        ? []
        : [...new Set(data.comicIds ?? existing.comics.map((c) => c.comic.id))];

      // Switching to single-use sets the limit to 1 unless one was given.
      let usageLimit = pick(data.usageLimit, existing.usageLimit);
      if (data.kind === "SINGLE_USE" && data.usageLimit === undefined) {
        usageLimit = 1;
      }

      const restrictedToUserId = pick(
        data.restrictedToUserId,
        existing.restrictedToUserId
      );
      const showAtCheckout = pick(data.showAtCheckout, existing.showAtCheckout);
      const firstOrderOnly = pick(data.firstOrderOnly, existing.firstOrderOnly);

      // A first-order coupon is used once per customer; an empty limit becomes 1.
      let perCustomerLimit = pick(
        data.perCustomerLimit,
        existing.perCustomerLimit
      );
      if (firstOrderOnly && perCustomerLimit === null) perCustomerLimit = 1;

      const merged: CouponShape = {
        kind,
        discountType,
        percentOff,
        amountOff,
        maxDiscount,
        currency: pick(data.currency, existing.currency),
        startsAt: pick(data.startsAt, existing.startsAt),
        endsAt: pick(data.endsAt, existing.endsAt),
        usageLimit,
        perCustomerLimit,
        allComics,
        comicCount: comicIds.length,
        restrictedToUserId,
        showAtCheckout,
        firstOrderOnly,
      };
      assertWellFormed(merged, existing);

      if (
        data.restrictedToUserId !== undefined ||
        data.comicIds !== undefined
      ) {
        await assertReferencesExist(tx, restrictedToUserId, comicIds);
      }

      if (data.countryCodes !== undefined) {
        await assertCountriesExist(tx, data.countryCodes);
      }
      if (data.currency !== undefined || data.countryCodes !== undefined) {
        await assertCurrencyFitsCountries(
          tx,
          merged.currency,
          pick(data.countryCodes, existing.countryCodes)
        );
      }

      // A code that customers may already hold or have used is not renamed.
      if (data.code !== undefined && data.code !== existing.code) {
        const used = await tx.couponRedemption.count({
          where: { couponId: id },
        });
        if (used > 0) {
          throw new ConflictError(
            "The code of a coupon that has been used cannot be changed. Create a new coupon instead"
          );
        }
      }

      // The total limit cannot be set below the uses already counted: redeemed ones
      // and reservations still inside the window. An unchanged limit always saves: the uses
      // can already exceed it, when a payment made within its hold was processed late.
      if (
        data.usageLimit !== undefined &&
        merged.usageLimit !== null &&
        merged.usageLimit !== existing.usageLimit
      ) {
        const counted = await tx.couponRedemption.count({
          where: {
            couponId: id,
            OR: [
              { status: "REDEEMED" },
              {
                status: "RESERVED",
                createdAt: { gt: reservationCutoff(new Date()) },
              },
            ],
          },
        });
        if (merged.usageLimit < counted) {
          throw new ValidationError(
            `This coupon has already been used or reserved ${counted} times, so the total limit cannot be lower than ${counted}.`
          );
        }
      }

      const updated = await tx.coupon.update({
        where: { id },
        data: {
          ...(data.code !== undefined && { code: data.code }),
          ...(data.name !== undefined && { name: data.name }),
          ...(data.description !== undefined && {
            description: data.description,
          }),
          kind,
          discountType,
          percentOff: toDecimal(percentOff),
          amountOff: toDecimal(amountOff),
          maxDiscount: toDecimal(maxDiscount),
          currency: merged.currency,
          startsAt: merged.startsAt,
          endsAt: merged.endsAt,
          usageLimit,
          perCustomerLimit,
          restrictedToUserId,
          allComics,
          ...(data.countryCodes !== undefined && {
            countryCodes: data.countryCodes,
          }),
          ...(data.coverTypes !== undefined && {
            coverTypes: data.coverTypes as CoverType[],
          }),
          ...(data.combinable !== undefined && { combinable: data.combinable }),
          showAtCheckout,
          firstOrderOnly,
          ...(data.isActive !== undefined && { isActive: data.isActive }),
          updatedById: adminId,
        },
      });

      // The comic list is replaced whenever it could have changed.
      if (data.allComics !== undefined || data.comicIds !== undefined) {
        await tx.couponComic.deleteMany({ where: { couponId: id } });
        if (comicIds.length > 0) {
          await tx.couponComic.createMany({
            data: comicIds.map((comicId) => ({ couponId: id, comicId })),
          });
        }
      }

      return tx.coupon.findUniqueOrThrow({
        where: { id: updated.id },
        include: COUPON_INCLUDE,
      });
    }, COUPON_TRANSACTION_OPTIONS)
    .catch((error: any) => {
      if (error.code === "P2002") throw duplicateCodeError();
      throw error;
    });

  const usage = (await usageFor([id])).get(id)!;
  logger.info({ couponId: id }, "Coupon updated");
  return toCouponResponse(row, usage);
}

// ============================================================
// STATUS, DELETE, READ
// ============================================================

/**
 * Flips the coupon on or off. With `isActive` it is set to exactly that instead,
 * so two quick clicks, or a page that is out of date, cannot end in the wrong
 * state.
 */
export async function toggleCouponStatus(
  id: string,
  adminId: string,
  isActive?: boolean
) {
  const row = await prisma.$transaction(async (tx) => {
    await lockCoupon(tx, id);
    const existing = await tx.coupon.findUniqueOrThrow({ where: { id } });
    return tx.coupon.update({
      where: { id },
      data: {
        isActive: isActive ?? !existing.isActive,
        updatedById: adminId,
      },
      include: COUPON_INCLUDE,
    });
  }, COUPON_TRANSACTION_OPTIONS);

  logger.info(
    { couponId: id, isActive: row.isActive },
    "Coupon status toggled"
  );
  return toCouponResponse(row, (await usageFor([id])).get(id)!);
}

export async function deleteCoupon(id: string) {
  await prisma.$transaction(async (tx) => {
    await lockCoupon(tx, id);
    const used = await tx.couponRedemption.count({ where: { couponId: id } });
    if (used > 0) {
      throw new ConflictError(
        "This coupon has been used and cannot be deleted. Deactivate it instead"
      );
    }
    await tx.coupon.delete({ where: { id } });
  }, COUPON_TRANSACTION_OPTIONS);

  logger.info({ couponId: id }, "Coupon deleted");
}

export async function getCoupon(id: string) {
  const row = await prisma.coupon.findUnique({
    where: { id },
    include: COUPON_INCLUDE,
  });
  if (!row) throw new NotFoundError("Coupon not found");
  return toCouponResponse(row, (await usageFor([id])).get(id)!);
}

export async function listCoupons(filters: ListCouponsQueryInput) {
  const where: Prisma.CouponWhereInput = {};
  if (filters.status) where.isActive = filters.status === "active";
  if (filters.kind) where.kind = filters.kind;
  if (filters.search) {
    where.OR = [
      { code: { contains: escapeLike(filters.search), mode: "insensitive" } },
      { name: { contains: escapeLike(filters.search), mode: "insensitive" } },
    ];
  }

  const [rows, total] = await prisma.$transaction([
    prisma.coupon.findMany({
      where,
      include: COUPON_INCLUDE,
      // Switched-off coupons (used ones cannot be deleted) sink below the live
      // ones, so the list does not fill up with them; newest first within each. The
      // coupons of one batch share a createdAt, so id keeps the pages stable.
      orderBy: [{ isActive: "desc" }, { createdAt: "desc" }, { id: "asc" }],
      skip: (filters.page - 1) * filters.pageSize,
      take: filters.pageSize,
    }),
    prisma.coupon.count({ where }),
  ]);

  const usage = await usageFor(rows.map((row) => row.id));

  return {
    coupons: rows.map((row) => toCouponResponse(row, usage.get(row.id)!)),
    pagination: {
      page: filters.page,
      pageSize: filters.pageSize,
      total,
      totalPages: Math.ceil(total / filters.pageSize),
    },
  };
}

// ============================================================
// BULK BATCHES
// ============================================================

/** What the totals of a batch need from each code; the list loads only this for the codes. */
const BATCH_CODE_SELECT = {
  id: true,
  batchId: true,
  code: true,
  isActive: true,
  usageLimit: true,
  endsAt: true,
} satisfies Prisma.CouponSelect;

type BatchCodeRow = Prisma.CouponGetPayload<{ select: typeof BATCH_CODE_SELECT }>;

/**
 * The totals of a bulk batch, over all its codes (whatever filter found it), and one
 * code as a sample: the codes of a batch share their rules, so the sample's discount
 * and dates describe the batch.
 */
function toBatchSummary(
  rows: BatchCodeRow[],
  sample: CouponRow,
  usage: Map<string, Usage>
) {
  const now = new Date();
  let activeCount = 0;
  let usedUpCount = 0;
  let expiredCount = 0;
  let redeemed = 0;
  let reserved = 0;
  for (const row of rows) {
    const used = usage.get(row.id)!;
    if (row.isActive) activeCount++;
    const usedUp = row.usageLimit !== null && used.redeemed >= row.usageLimit;
    if (usedUp) usedUpCount++;
    // Counted like the batch switch skips them: a code both used up and expired counts as used up.
    else if (row.endsAt !== null && row.endsAt < now) expiredCount++;
    redeemed += used.redeemed;
    reserved += used.reserved;
  }
  return {
    id: sample.batchId!,
    name: sample.name,
    kind: sample.kind,
    createdAt: sample.createdAt,
    codeCount: rows.length,
    activeCount,
    usedUpCount,
    expiredCount,
    redeemed,
    reserved,
    sample: toCouponResponse(sample, usage.get(sample.id)!),
  };
}

/**
 * The codes of the given batches, by code, with their usage, and the full first code
 * of each batch as its sample. Only the fields the totals need are loaded for the
 * codes, so a page of large batches stays light.
 */
async function loadBatches(batchIds: string[]) {
  const rows =
    batchIds.length === 0
      ? []
      : await prisma.coupon.findMany({
          where: { batchId: { in: batchIds } },
          select: BATCH_CODE_SELECT,
          orderBy: { code: "asc" },
        });
  const byBatch = new Map<string, BatchCodeRow[]>();
  for (const row of rows) {
    const list = byBatch.get(row.batchId!) ?? [];
    list.push(row);
    byBatch.set(row.batchId!, list);
  }
  const sampleIds = [...byBatch.values()].map((list) => list[0]!.id);
  const [usage, samples] = await Promise.all([
    usageFor(rows.map((row) => row.id)),
    prisma.coupon.findMany({
      where: { id: { in: sampleIds } },
      include: COUPON_INCLUDE,
    }),
  ]);
  const sampleByBatch = new Map(samples.map((row) => [row.batchId!, row]));
  return { byBatch, sampleByBatch, usage };
}

/**
 * The admin list with each bulk batch folded into one row. The filters match single
 * codes; a batch is listed when any of its codes matches, and its totals cover the
 * whole batch. The order is the flat list's: rows with something switched on first,
 * then newest first (a batch's codes share one creation time).
 */
export async function listCouponsGrouped(filters: ListCouponsQueryInput) {
  const conditions: Prisma.Sql[] = [];
  if (filters.status) {
    conditions.push(Prisma.sql`"isActive" = ${filters.status === "active"}`);
  }
  if (filters.kind) {
    conditions.push(Prisma.sql`"kind" = ${filters.kind}::"CouponKind"`);
  }
  if (filters.search) {
    const pattern = `%${escapeLike(filters.search)}%`;
    conditions.push(
      Prisma.sql`("code" ILIKE ${pattern} OR "name" ILIKE ${pattern})`
    );
  }
  const where =
    conditions.length > 0
      ? Prisma.sql`WHERE ${Prisma.join(conditions, " AND ")}`
      : Prisma.empty;

  // One row per single coupon or per batch. A batch id and a coupon id are both
  // UUIDs, so the two kinds of key cannot collide.
  const [items, counted] = await prisma.$transaction([
    prisma.$queryRaw<{ key: string; isBatch: boolean }[]>`
      SELECT COALESCE("batchId", "id") AS "key",
             bool_or("batchId" IS NOT NULL) AS "isBatch"
      FROM "coupons"
      ${where}
      GROUP BY COALESCE("batchId", "id")
      ORDER BY bool_or("isActive") DESC, max("createdAt") DESC, min("id") ASC
      LIMIT ${filters.pageSize} OFFSET ${(filters.page - 1) * filters.pageSize}`,
    prisma.$queryRaw<{ total: number }[]>`
      SELECT COUNT(DISTINCT COALESCE("batchId", "id"))::int AS "total"
      FROM "coupons"
      ${where}`,
  ]);
  const total = counted[0]?.total ?? 0;

  const singleIds = items.filter((item) => !item.isBatch).map((item) => item.key);
  const batchIds = items.filter((item) => item.isBatch).map((item) => item.key);
  const [singles, batches] = await Promise.all([
    prisma.coupon.findMany({
      where: { id: { in: singleIds } },
      include: COUPON_INCLUDE,
    }),
    loadBatches(batchIds),
  ]);
  const singleUsage = await usageFor(singles.map((row) => row.id));
  const singleById = new Map(singles.map((row) => [row.id, row]));

  type ListItem =
    | { type: "batch"; batch: ReturnType<typeof toBatchSummary> }
    | { type: "coupon"; coupon: ReturnType<typeof toCouponResponse> };
  const listItems = items.flatMap((item): ListItem[] => {
    if (item.isBatch) {
      const rows = batches.byBatch.get(item.key);
      const sample = batches.sampleByBatch.get(item.key);
      // Deleted between the two reads: left out rather than shown empty.
      if (!rows || !sample) return [];
      // A batch of one code (made with a quantity of 1, or all others deleted) is
      // shown as the coupon it is.
      if (rows.length === 1) {
        return [{ type: "coupon", coupon: toCouponResponse(sample, batches.usage.get(sample.id)!) }];
      }
      return [{ type: "batch", batch: toBatchSummary(rows, sample, batches.usage) }];
    }
    const row = singleById.get(item.key);
    return row
      ? [{ type: "coupon", coupon: toCouponResponse(row, singleUsage.get(row.id)!) }]
      : [];
  });

  return {
    items: listItems,
    pagination: {
      page: filters.page,
      pageSize: filters.pageSize,
      total,
      totalPages: Math.ceil(total / filters.pageSize),
    },
  };
}

/** A bulk batch's totals and every one of its codes, by code. */
export async function getCouponBatch(batchId: string) {
  const rows = await prisma.coupon.findMany({
    where: { batchId },
    include: COUPON_INCLUDE,
    orderBy: { code: "asc" },
  });
  if (rows.length === 0) throw new NotFoundError("Coupon batch not found");
  const usage = await usageFor(rows.map((row) => row.id));
  return {
    batch: toBatchSummary(rows, rows[0]!, usage),
    coupons: rows.map((row) => toCouponResponse(row, usage.get(row.id)!)),
  };
}

/**
 * Switches every code of a bulk batch off, or on. Codes that are used up (their
 * paid uses have reached the limit) or past their end date stay off when the batch
 * is switched on: they cannot be used again, and the sweeps would only switch them
 * off again.
 * Takes the same row locks as a single-coupon change, in id order, so it cannot
 * interleave with a checkout reserving one of the codes.
 */
export async function setCouponBatchStatus(
  batchId: string,
  adminId: string,
  isActive: boolean
) {
  const result = await prisma.$transaction(async (tx) => {
    const locked = await tx.$queryRaw<{ id: string }[]>`
      SELECT "id" FROM "coupons" WHERE "batchId" = ${batchId}
      ORDER BY "id" FOR UPDATE`;
    if (locked.length === 0) throw new NotFoundError("Coupon batch not found");

    let ids = locked.map((row) => row.id);
    let skippedUsedUp = 0;
    let skippedExpired = 0;
    if (isActive) {
      const usedUp = await tx.$queryRaw<{ id: string }[]>`
        SELECT c."id" FROM "coupons" AS c
        WHERE c."batchId" = ${batchId}
          AND c."usageLimit" IS NOT NULL
          AND (
            SELECT COUNT(*) FROM "coupon_redemptions" AS r
            WHERE r."couponId" = c."id" AND r."status" = 'REDEEMED'
          ) >= c."usageLimit"`;
      const usedUpIds = new Set(usedUp.map((row) => row.id));
      // The same test as the expiry sweep; a code both used up and expired counts as used up.
      const expired = await tx.coupon.findMany({
        where: { batchId, endsAt: { lt: new Date() } },
        select: { id: true },
      });
      const expiredIds = new Set(
        expired.map((row) => row.id).filter((id) => !usedUpIds.has(id))
      );
      skippedUsedUp = usedUpIds.size;
      skippedExpired = expiredIds.size;
      ids = ids.filter((id) => !usedUpIds.has(id) && !expiredIds.has(id));
    }

    const { count } = await tx.coupon.updateMany({
      where: { id: { in: ids }, isActive: !isActive },
      data: { isActive, updatedById: adminId },
    });
    return { changed: count, skippedUsedUp, skippedExpired };
  }, COUPON_TRANSACTION_OPTIONS);

  logger.info(
    { batchId, isActive, ...result },
    "Coupon batch status changed"
  );
  // The counts only: the admin list is reloaded after the change, and a read here
  // could fail after the change was already saved.
  return result;
}

// ============================================================
// FIND A CUSTOMER FOR A CUSTOMER-ONLY COUPON
// ============================================================

/**
 * Registered users matching a name or email, for choosing who a coupon is
 * reserved for. Searches every account, not only customers who have paid: a
 * coupon is often a welcome offer for someone who has not ordered yet.
 */
export async function searchCouponCustomers(search: string) {
  return prisma.user.findMany({
    where: {
      OR: [
        { name: { contains: escapeLike(search), mode: "insensitive" } },
        { email: { contains: escapeLike(search), mode: "insensitive" } },
      ],
      // An account emptied on request is nobody.
      NOT: { email: { endsWith: ERASED_EMAIL_DOMAIN } },
    },
    select: { id: true, name: true, email: true },
    orderBy: { name: "asc" },
    take: 10,
  });
}

// ============================================================
// SWITCH OFF EXPIRED AND USED-UP COUPONS
// ============================================================

/**
 * Turns off every active coupon whose total usage limit has been reached by paid
 * uses (REDEEMED), so a used single-use code leaves the live part of the admin
 * list by itself. A coupon with no total limit is never used up. Unpaid holds
 * (RESERVED) do not count: they may still lapse. Checkout does not depend on this,
 * it counts the uses itself, so a used-up coupon is refused either way; only the
 * message changes (an off coupon reads "not valid" instead of "used up").
 *
 * With `couponIds` only those coupons are looked at; without, every active coupon
 * with a limit (the sweep, which also catches coupons used up before this existed).
 * The check and the switch-off are one statement, so an admin raising the limit at
 * the same moment keeps the coupon on.
 *
 * Returns how many coupons were switched off.
 */
export async function switchOffUsedUpCoupons(
  couponIds?: string[]
): Promise<number> {
  // An empty list names no coupon (and Prisma.join refuses one).
  if (couponIds?.length === 0) return 0;
  return switchOffUsedUp(
    couponIds
      ? Prisma.sql`AND c."id" IN (${Prisma.join(couponIds)})`
      : Prisma.empty
  );
}

/** The payment path: switches off the coupon of a just-paid order if that was its last use. */
export async function switchOffUsedUpCouponOfOrder(orderId: string) {
  await switchOffUsedUp(
    Prisma.sql`AND c."id" IN (
      SELECT "couponId" FROM "coupon_redemptions"
      WHERE "orderId" = ${orderId} AND "status" = 'REDEEMED'
    )`
  );
}

// One statement, so the count of paid uses and the switch-off are decided on the
// same row at the same moment: two payments, or an admin raising the limit, cannot
// slip between a read and a write. "updatedAt" is set by hand (a raw statement
// does not), which also makes a customer applying that exact code try again.
async function switchOffUsedUp(scope: Prisma.Sql): Promise<number> {
  const count = await prisma.$executeRaw`
    UPDATE "coupons" AS c
    SET "isActive" = false, "updatedAt" = NOW()
    WHERE c."isActive" = true
      AND c."usageLimit" IS NOT NULL
      ${scope}
      AND (
        SELECT COUNT(*) FROM "coupon_redemptions" AS r
        WHERE r."couponId" = c."id" AND r."status" = 'REDEEMED'
      ) >= c."usageLimit"`;
  if (count > 0) logger.info({ count }, "Used-up coupons switched off");
  return count;
}

/**
 * Turns off every active coupon whose end date has passed, so the admin list
 * shows it as off without anyone having to do it by hand. Run on a timer from
 * jobs/workers/index.ts. Checkout does not depend on this: it compares the end
 * date itself, so a coupon is refused the moment it expires even if this has
 * not run yet. Safe to run twice or from two servers (the update only matches
 * coupons that are still on and expired). If an admin extends the end date at
 * the same moment, the database re-checks the condition after the admin's change
 * and leaves the coupon alone.
 *
 * Returns how many coupons were switched off.
 */
export async function sweepExpiredCoupons(): Promise<number> {
  const { count } = await prisma.coupon.updateMany({
    where: { isActive: true, endsAt: { lt: new Date() } },
    data: { isActive: false },
  });
  if (count > 0) logger.info({ count }, "Expired coupons switched off");
  // The same timer also retires the coupons that have been used up.
  return count + (await switchOffUsedUpCoupons());
}
