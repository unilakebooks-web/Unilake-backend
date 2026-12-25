// File names of the GST billing PDFs, one pure function for all five kinds.
//
//   BOS  [Serial]_[Child]_[Softcover|Hardcover]_[Book]_[Session].pdf
//   CN   the refunded Bill of Supply's name with the serial replaced (so the pair sorts together)
//   RV, INV, RFV  [Serial]_[Child]_[Book]_[Session].pdf   (no cover type: the cover is not chosen yet)
//
// Underscores are allowed in the file name, never inside the serial. Spaces inside a name stay as they are
// (the approved examples keep "Little Book of Profession"); only characters that are unsafe in a file name are
// removed. An order of several books uses the first book's name plus _MultiOrder.

import type { BillingDocType } from "./billingTypes.js";

export type BillingCoverType = "SOFTCOVER" | "HARDCOVER";

const COVER_LABEL: Record<BillingCoverType, string> = {
  SOFTCOVER: "Softcover",
  HARDCOVER: "Hardcover",
};

export const MULTI_ORDER_SUFFIX = "_MultiOrder";

// Most file systems allow 255 bytes in a name. The whole name stays well inside that, counted in UTF-8 bytes
// because a name in Hindi takes three bytes a letter.
const MAX_FILENAME_BYTES = 200;
const MAX_CHILD_CHARS = 40;
const MAX_CHILD_BYTES = 90;
const MAX_SESSION_BYTES = 64;
const SERIAL_PATTERN = /^(BOS|RV|INV|RFV|CN)-\d{2}-\d{2}-\d{5,}$/;

// Windows forbids \ / : * ? " < > |; control characters, line breaks and text direction marks are never wanted
// in a name either.
// eslint-disable-next-line no-control-regex
const UNSAFE =
  /[\\/:*?"<>|\u0000-\u001f\u007f-\u009f\u2028\u2029\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g;

/** One part of a name with the unsafe characters removed, spaces kept (runs of spaces become one). */
export function cleanNamePart(value: string | null | undefined): string {
  if (!value) return "";
  return value
    .replace(UNSAFE, "")
    .replace(/\s+/g, " ")
    .replace(/^[\s.]+|[\s.]+$/g, "");
}

const byteLength = (value: string) => Buffer.byteLength(value, "utf8");

/** Cuts by whole characters so a letter is never split, to at most this many UTF-8 bytes. */
function truncateBytes(value: string, maxBytes: number): string {
  let out = "";
  let bytes = 0;
  for (const char of value) {
    const size = byteLength(char);
    if (bytes + size > maxBytes) break;
    out += char;
    bytes += size;
  }
  return out.replace(/[\s.]+$/, "");
}

export type BillingFilenameInput = {
  docType: BillingDocType;
  serial: string;
  childName: string | null | undefined;
  /** Used by BOS and CN only; the other kinds leave the cover type out. */
  coverType: BillingCoverType;
  /** The book names on the order. More than one book gives the first name plus _MultiOrder. */
  bookTitles: readonly string[];
  sessionString: string | null | undefined;
};

export function buildBillingFilename(input: BillingFilenameInput): string {
  if (
    !SERIAL_PATTERN.test(input.serial) ||
    !input.serial.startsWith(`${input.docType}-`)
  ) {
    throw new RangeError(
      `Serial ${input.serial} does not belong to a ${input.docType}`
    );
  }

  const child = truncateBytes(
    Array.from(cleanNamePart(input.childName))
      .slice(0, MAX_CHILD_CHARS)
      .join(""),
    MAX_CHILD_BYTES
  );
  const cover =
    input.docType === "BOS" || input.docType === "CN"
      ? COVER_LABEL[input.coverType]
      : "";
  const session = truncateBytes(
    cleanNamePart(input.sessionString),
    MAX_SESSION_BYTES
  );

  const titles = input.bookTitles
    .map(cleanNamePart)
    .filter((t) => t.length > 0);
  const multi = input.bookTitles.length > 1;
  const suffix = multi ? MULTI_ORDER_SUFFIX : "";

  // The book name is the part that gives way when the whole name would be too long.
  const fixed = [input.serial, child, cover, session].filter(
    (p) => p.length > 0
  );
  const fixedBytes =
    byteLength(fixed.join("_")) + byteLength(suffix) + byteLength("_.pdf") + 1;
  const title = truncateBytes(
    titles[0] ?? "",
    Math.max(MAX_FILENAME_BYTES - fixedBytes, 0)
  );

  const parts = [
    input.serial,
    child,
    cover,
    `${title}${suffix}`,
    session,
  ].filter((p) => p.length > 0);
  return `${parts.join("_")}.pdf`;
}

/**
 * The Credit Note's file name: the refunded Bill of Supply's name exactly, with the Credit Note's serial in
 * place of the bill's, so each refund pairs one to one with its original.
 */
export function buildCreditNoteFilename(
  creditNoteSerial: string,
  billOfSupplyFilename: string
): string {
  if (!/^CN-\d{2}-\d{2}-\d{5,}$/.test(creditNoteSerial)) {
    throw new RangeError(`Not a Credit Note serial: ${creditNoteSerial}`);
  }
  const match = /^BOS-\d{2}-\d{2}-\d{5,}(_.*\.pdf)$/s.exec(
    billOfSupplyFilename
  );
  if (!match) {
    throw new RangeError(
      `Not a Bill of Supply file name: ${billOfSupplyFilename}`
    );
  }
  return `${creditNoteSerial}${match[1]}`;
}
