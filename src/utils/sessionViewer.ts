import type { Request } from "express";
import { fromNodeHeaders } from "better-auth/node";
import { auth } from "../lib/auth.js";
import { prisma } from "../lib/prisma.js";
import { logger } from "../lib/logger.js";
import { ForbiddenError, UnauthorizedError } from "./errors.js";

/**
 * Who is looking at a book link. The link itself is a shared secret that can leak
 * (browser history, a forwarded message, a screenshot), so the personal details
 * stored on the session are shown only to the signed-in owner, or to staff.
 * The child's name, age and pictures are not hidden: the preview and the share
 * card already show them to anyone with the link.
 */
export interface SessionViewer {
  userId: string | null;
  isStaff: boolean;
}

/**
 * The delivery address, phone and notification email: the details that are not part of the book.
 * The same fields are hidden from readers and, on a session that has an owner, closed to
 * other writers. If the two sets ever need to differ, split this into two constants.
 */
const HIDDEN_SESSION_FIELDS = [
  "notificationEmail",
  "shippingName",
  "shippingLine1",
  "shippingLine2",
  "shippingCity",
  "shippingState",
  "shippingZip",
  "shippingPhone",
] as const;

/** The delivery address fields: written only once the session has an owner. */
const ADDRESS_FIELDS = [
  "shippingName",
  "shippingLine1",
  "shippingLine2",
  "shippingCity",
  "shippingState",
  "shippingZip",
  "shippingPhone",
] as const;

/** Reads the signed-in caller, if any. Never throws: no valid login means an anonymous viewer. */
export async function readViewer(req: Request): Promise<SessionViewer> {
  try {
    const sessionData = await auth.api.getSession({
      headers: fromNodeHeaders(req.headers),
    });
    const user = sessionData?.user;
    if (!user) return { userId: null, isStaff: false };
    const role = user.role;
    return {
      userId: user.id,
      isStaff: role === "ADMIN",
    };
  } catch (err) {
    // No valid login: the viewer stays anonymous.
    logger.warn({ err }, "Could not read the viewer of a session");
    return { userId: null, isStaff: false };
  }
}

/** Staff, or the signed-in account the session belongs to. A session with no owner has no owner view. */
export function canSeeDetails(
  sessionUserId: string | null | undefined,
  viewer: SessionViewer
): boolean {
  if (viewer.isStaff) return true;
  return !!sessionUserId && viewer.userId === sessionUserId;
}

/**
 * Returns the session with the personal fields set to null and `detailsHidden: true`
 * unless the viewer may see them. Everything else is passed through unchanged.
 */
export function redactSessionDetails<T extends { userId?: string | null }>(
  session: T,
  viewer: SessionViewer
): T & { detailsHidden?: true } {
  if (canSeeDetails(session.userId, viewer)) return session;
  const copy: Record<string, unknown> = { ...session };
  for (const field of HIDDEN_SESSION_FIELDS) {
    if (field in copy) copy[field] = null;
  }
  // Others learn that an order was cancelled, so their screen stops waiting, but nothing about the money.
  if (copy.cancellation) copy.cancellation = {};
  if ("refundedPaymentIds" in copy) copy.refundedPaymentIds = [];
  // Both name the child of another book of the owner.
  if ("previewMove" in copy) copy.previewMove = null;
  if (copy.previewCredit) copy.previewCredit = { ...copy.previewCredit, paidFor: null };
  // Not shown anywhere in the book, so on an owned session it is the owner's too. A session with no
  // owner keeps it, or a visitor who is not signed in could not carry it to another photo.
  if (session.userId && "birthMonth" in copy) copy.birthMonth = null;
  copy.detailsHidden = true;
  return copy as T & { detailsHidden?: true };
}

/** Looks up the owner, for responses that do not carry it (the checkout answer). */
export async function viewerCanSeeSession(
  sessionId: string,
  viewer: SessionViewer
): Promise<boolean> {
  if (viewer.isStaff) return true;
  if (!viewer.userId) return false;
  const row = await prisma.orderSession.findUnique({
    where: { id: sessionId },
    select: { userId: true },
  });
  return canSeeDetails(row?.userId, viewer);
}

/**
 * Fields that change the book or the price. On a session that has an owner they are
 * closed to other writers too: otherwise anyone holding the link could switch the owner's
 * country or cover, or keep touching the session so the owner's checkout is refused.
 */
const OWNER_ONLY_BOOK_FIELDS = [
  "shippingCountry",
  "coverType",
  "childName",
  "age",
  "birthMonth",
  "pronounKey",
] as const;

/**
 * A session that has an owner takes new details only from that owner or from staff. A
 * session with no owner yet takes the book fields and the email before sign-in, but not the address.
 */
export async function assertMayWriteDetails(
  sessionId: string,
  body: Record<string, unknown> | undefined,
  viewer: SessionViewer
): Promise<void> {
  if (
    !body ||
    ![...HIDDEN_SESSION_FIELDS, ...OWNER_ONLY_BOOK_FIELDS].some(
      (field) => body[field] !== undefined
    )
  )
    return;
  if (viewer.isStaff) return;
  const row = await prisma.orderSession.findUnique({
    where: { id: sessionId },
    select: { userId: true },
  });
  if (!row) return;
  if (!row.userId) {
    // The address is only entered after sign-in. Writing it onto a session that
    // has no owner yet would later block the real owner from claiming it.
    if (ADDRESS_FIELDS.some((field) => body[field] !== undefined)) {
      throw new ForbiddenError("Sign in first, then add the delivery address.");
    }
    return;
  }
  if (viewer.userId === row.userId) return;
  throw new ForbiddenError(
    "Please sign in to the account this order belongs to, then change these details."
  );
}

/**
 * What this viewer may do with the view-only share link of a session:
 * "manage" (the owner or staff), "claim" (signed in and the session has no owner, so it can
 * first be attached to this account), "signIn" (not signed in) or "otherAccount".
 */
export type ShareAccess = "manage" | "claim" | "signIn" | "otherAccount";

export async function readShareAccess(
  sessionId: string,
  viewer: SessionViewer
): Promise<ShareAccess> {
  if (viewer.isStaff) return "manage";
  if (!viewer.userId) return "signIn";
  const row = await prisma.orderSession.findUnique({
    where: { id: sessionId },
    select: {
      userId: true,
      shippingName: true,
      shippingLine1: true,
      shippingLine2: true,
      shippingCity: true,
      shippingState: true,
      shippingZip: true,
      shippingPhone: true,
    },
  });
  if (canSeeDetails(row?.userId, viewer)) return "manage";
  // Same rule as attaching a session: one with no owner but with an address is not up for grabs.
  if (!row || row.userId || ADDRESS_FIELDS.some((field) => row[field])) {
    return "otherAccount";
  }
  return "claim";
}

/** Creating, changing or stopping a share link: only the signed-in owner of the session, or staff. */
export async function assertMayManageShare(
  sessionId: string,
  viewer: SessionViewer
): Promise<void> {
  const access = await readShareAccess(sessionId, viewer);
  if (access === "manage") return;
  if (access === "signIn") {
    throw new UnauthorizedError("Please sign in to share this book.");
  }
  throw new ForbiddenError(
    "Only the account this book belongs to can share it."
  );
}
