// src/services/billOfSupply.service.ts
//
// Bill of Supply for paid INR orders.
//
// Two halves:
//   1. assignBillNumber - runs inside the payment-captured transaction and
//      gives the order its permanent serial ("BOS-26-00001") and issue date.
//   2. buildBillOfSupplyPdf - builds the PDF in memory when an admin downloads
//      it. Nothing is stored: not the PDF, not in R2. Re-downloading rebuilds
//      the same bill from the order's saved number, date, book title and snapshot fields.

import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
// @pdf-lib/fontkit's Indic (Devanagari) shaper is compiled with Babel
// generators but does not bundle their runtime, so laying out Hindi text
// throws "regeneratorRuntime is not defined" without this global install.
import "regenerator-runtime/runtime.js";
import { PDFDocument, rgb, type PDFFont, type PDFPage } from "pdf-lib";
import { prisma } from "../lib/prisma.js";
import { ConflictError, NotFoundError } from "../utils/errors.js";
import type { Prisma } from "../generated/prisma/client.js";
import { SELLER_GSTIN } from "../config/seller.js";
import { PREVIEW_INVOICE_PREFIX } from "../config/paidPreview.js";
import { splitInclusiveTax } from "../utils/paidPreview.js";
import { buildBillOfSupplyDownloadFilename } from "../utils/pdfFilename.js";

const ASSETS_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../assets"
);

// -- Seller details (fixed, printed on every bill) --------------------------

const SELLER_LINES = [
  "971, Babulal Karkhana",
  "Jhansi - 284001",
  "Uttar Pradesh",
  `GSTIN: ${SELLER_GSTIN}`,
  "Phone: 9277163463",
];
const SELLER_NAME = "Unilake Creations";
const HSN_CODE = "4903";
const BILL_PREFIX = "BOS";
const IST = "Asia/Kolkata";

// ============================================================
// 1. NUMBERING
// ============================================================

/**
 * The Indian financial year (April–March) a moment falls in, keyed by the
 * calendar year it starts in: 15 Mar 2027 → 2026 (FY 2026-27). Judged in IST,
 * so a payment at 00:30 on 1 April IST counts in the new year even though it
 * is still 31 March in UTC.
 */
function financialYearOf(date: Date): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: IST,
    year: "numeric",
    month: "numeric",
  }).formatToParts(date);
  const year = Number(parts.find((p) => p.type === "year")!.value);
  const month = Number(parts.find((p) => p.type === "month")!.value);
  return month >= 4 ? year : year - 1;
}

/** "BOS-26-00001" - FY 2026-27, serial 1. Printed with a leading "#". */
function formatBillNumber(financialYear: number, serial: number): string {
  const yy = String(financialYear % 100).padStart(2, "0");
  return `${BILL_PREFIX}-${yy}-${String(serial).padStart(5, "0")}`;
}

/**
 * Gives an order its Bill of Supply number and issue date. Call ONLY inside
 * the transaction that flips the order to PAID, and only when that flip
 * actually happened - so each paid order gets exactly one number, a webhook
 * redelivery never takes a second, and a rolled-back payment takes none.
 *
 * The counter is advanced with one INSERT … ON CONFLICT … RETURNING, which
 * Postgres runs atomically: two payments committing at the same instant get
 * consecutive numbers, never the same one. The first payment of a new
 * financial year creates that year's row at serial 1.
 */
export async function assignBillNumber(
  tx: Prisma.TransactionClient,
  orderId: string,
  paidAt: Date
): Promise<string> {
  const financialYear = financialYearOf(paidAt);

  // The book's title as it is now, kept on the order so that renaming the book
  // later does not change this bill. Read first, before the counter row below is
  // locked, so that lock is held for as short a time as possible.
  const { orderSession } = await tx.order.findUniqueOrThrow({
    where: { id: orderId },
    select: { orderSession: { select: { comic: { select: { title: true } } } } },
  });

  const [counter] = await tx.$queryRaw<{ lastSerial: number }[]>`
    INSERT INTO "bill_counters" ("financialYear", "lastSerial", "updatedAt")
    VALUES (${financialYear}, 1, NOW())
    ON CONFLICT ("financialYear")
    DO UPDATE SET "lastSerial" = "bill_counters"."lastSerial" + 1, "updatedAt" = NOW()
    RETURNING "lastSerial"
  `;

  if (!counter) {
    // RETURNING always yields the row; this only guards the type.
    throw new Error(`Bill counter returned no row for FY ${financialYear}`);
  }

  const billNumber = formatBillNumber(financialYear, Number(counter.lastSerial));

  await tx.order.update({
    where: { id: orderId },
    data: {
      billNumber,
      billIssuedAt: paidAt,
      billBookTitle: orderSession.comic.title,
    },
  });

  return billNumber;
}

// ============================================================
// 2. PDF
// ============================================================

/** Everything the bill needs, loaded and checked. */
async function loadBillData(orderId: string) {
  const order = await prisma.order.findUnique({
    where: { id: orderId },
    select: {
      billNumber: true,
      billIssuedAt: true,
      billBookTitle: true,
      coverType: true,
      amount: true,
      listAmount: true,
      discountAmount: true,
      previewAdvance: true,
      previewDiscount: true,
      currency: true,
      shippingName: true,
      shippingLine1: true,
      shippingLine2: true,
      shippingCity: true,
      shippingState: true,
      shippingZip: true,
      shippingPhone: true,
      orderSession: {
        select: { childName: true, comic: { select: { title: true } } },
      },
    },
  });

  if (!order) {
    throw new NotFoundError("Order not found");
  }

  if (!order.billNumber || !order.billIssuedAt) {
    throw new ConflictError(
      "This order has no Bill of Supply. Bills are issued only for INR orders paid after billing was switched on."
    );
  }

  return { ...order, billNumber: order.billNumber, billIssuedAt: order.billIssuedAt };
}

// -- Fonts -------------------------------------------------------------------
//
// Noto Sans for Latin text and the ₹ sign, Noto Sans Devanagari for Hindi. A
// string is split into runs and each run drawn in whichever font has its
// glyphs, so a Hindi name or address prints instead of crashing the PDF (the
// built-in PDF fonts cannot encode anything outside Latin-1). Characters
// neither font has are printed as "?".
//
// Known limit: pdf-lib does not fully shape Devanagari, so some conjuncts may
// render as their separate letters. Still readable.

type FontPair = { font: PDFFont; chars: Set<number> };
/** `deva` is null on bills with no Hindi text - see embedFonts. */
type Fonts = { latin: FontPair; deva: FontPair | null };

async function loadFontBytes(file: string) {
  return readFile(path.join(ASSETS_DIR, "fonts", file));
}

const DEVANAGARI = /[ऀ-ॿ꣠-ꣿ]/;

/** A stand-in for the Devanagari fonts on bills with no Hindi in them. */
const NO_FONT: FontPair | null = null;

/**
 * Fonts are embedded WHOLE (`subset: false`): pdf-lib's subsetting drops
 * glyphs from the Noto fonts and scrambles text extraction once two fonts are
 * mixed. Whole fonts make the file larger, so the Devanagari pair is embedded
 * only when the bill actually contains Hindi text.
 */
async function embedFonts(pdf: PDFDocument, needsDevanagari: boolean) {
  const embed = async (file: string): Promise<FontPair> => {
    const font = await pdf.embedFont(await loadFontBytes(file), { subset: false });
    return { font, chars: new Set(font.getCharacterSet()) };
  };

  const [regular, bold, devaRegular, devaBold] = await Promise.all([
    embed("NotoSans-Regular.ttf"),
    embed("NotoSans-Bold.ttf"),
    needsDevanagari ? embed("NotoSansDevanagari-Regular.ttf") : NO_FONT,
    needsDevanagari ? embed("NotoSansDevanagari-Bold.ttf") : NO_FONT,
  ]);

  return {
    regular: { latin: regular, deva: devaRegular } as Fonts,
    bold: { latin: bold, deva: devaBold } as Fonts,
  };
}

type Run = { text: string; font: PDFFont };

/** Zero-width joiner / non-joiner, which steer how Devanagari letters combine. */
const JOINERS = /[‌‍]/;

/**
 * Splits text into runs, each drawn in one font. Devanagari goes to the
 * Devanagari font first - Noto Sans also carries Devanagari glyphs, but only
 * the dedicated font has the shaping rules that join the letters properly.
 * Spaces and joiners inside Hindi stay in the Hindi run so a phrase is shaped
 * as one piece. Everything else uses Noto Sans; anything neither font has
 * prints as "?".
 */
function toRuns(text: string, fonts: Fonts): Run[] {
  const runs: Run[] = [];

  for (const ch of text) {
    const code = ch.codePointAt(0)!;
    const last = runs[runs.length - 1];
    const inHindiRun = fonts.deva !== null && last?.font === fonts.deva.font;

    const wantsDeva =
      fonts.deva !== null &&
      fonts.deva.chars.has(code) &&
      (DEVANAGARI.test(ch) || (inHindiRun && (/\s/.test(ch) || JOINERS.test(ch))));

    const pair = wantsDeva
      ? fonts.deva
      : fonts.latin.chars.has(code)
        ? fonts.latin
        : fonts.deva?.chars.has(code)
          ? fonts.deva
          : null;

    const font = pair?.font ?? fonts.latin.font;
    const glyph = pair ? ch : "?";

    if (last && last.font === font) last.text += glyph;
    else runs.push({ text: glyph, font });
  }

  return runs;
}

/**
 * pdf-lib measures Devanagari with the shaper's mark positioning but draws it
 * without, so a Hindi run comes out wider on the page than it measures.
 * Padding the measurement keeps wrapped Hindi inside its column.
 */
const DEVANAGARI_WIDTH_FACTOR = 1.25;

function runWidth(run: Run, size: number, fonts: Fonts): number {
  const width = run.font.widthOfTextAtSize(run.text, size);
  return run.font === fonts.deva?.font ? width * DEVANAGARI_WIDTH_FACTOR : width;
}

function textWidth(text: string, size: number, fonts: Fonts): number {
  return toRuns(text, fonts).reduce((sum, run) => sum + runWidth(run, size, fonts), 0);
}

type DrawOpts = {
  x: number;
  y: number;
  size: number;
  fonts: Fonts;
  color?: ReturnType<typeof rgb>;
};

function drawText(page: PDFPage, text: string, opts: DrawOpts) {
  let x = opts.x;
  for (const run of toRuns(text, opts.fonts)) {
    page.drawText(run.text, {
      x,
      y: opts.y,
      size: opts.size,
      font: run.font,
      color: opts.color ?? BLACK,
    });
    x += runWidth(run, opts.size, opts.fonts);
  }
}

/** Word-wraps to `maxWidth`; a single word longer than the line is split. */
function wrapText(text: string, maxWidth: number, size: number, fonts: Fonts): string[] {
  const lines: string[] = [];
  let line = "";

  for (const word of text.split(/\s+/).filter(Boolean)) {
    const candidate = line ? `${line} ${word}` : word;
    if (textWidth(candidate, size, fonts) <= maxWidth) {
      line = candidate;
      continue;
    }
    if (line) lines.push(line);

    // Over-long word: break it character by character.
    line = "";
    for (const ch of word) {
      if (textWidth(line + ch, size, fonts) > maxWidth && line) {
        lines.push(line);
        line = ch;
      } else {
        line += ch;
      }
    }
  }

  if (line) lines.push(line);
  return lines;
}

// -- Formatting --------------------------------------------------------------

/** "₹1,500.00" - Indian digit grouping. */
function formatRupees(amount: Prisma.Decimal): string {
  return `₹${Number(amount).toLocaleString("en-IN", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

/** "29/10/2026", in IST. */
function formatIssueDate(date: Date): string {
  return date.toLocaleDateString("en-GB", { timeZone: IST });
}

// -- Layout ------------------------------------------------------------------
//
// A4 portrait, measured from the client's final layout ("Bill of Supply with
// discount tab - final", 595.5 x 842.25 pt): every position below is read from
// that PDF's own drawing instructions, in points from the top-left corner.
// pdf-lib's y axis runs UP from the bottom edge, so `top()` converts a distance
// from the top of the page.
//
// The sample is set in Arial; the bill uses Noto Sans (it also carries the ₹ sign
// and Hindi), which is a little wider, so the font sizes below are the ones at
// which Noto Sans text is as wide as the sample's.

const PAGE_WIDTH = 595.28;
const PAGE_HEIGHT = 841.89;
const top = (fromTop: number) => PAGE_HEIGHT - fromTop;

const BLACK = rgb(0, 0, 0);
const WHITE = rgb(1, 1, 1);
const HEADER_FILL = rgb(0.149, 0.149, 0.149); // #262626
const LOGO_TILE_FILL = rgb(0.549, 0.239, 0.494); // #8C3D7E

const BODY_SIZE = 10.8;
const LINE_GAP = 15;

/** Table column edges (pt), left to right: S.No | Description | HSN | Rate | QTY | Amount. */
const COLS: readonly number[] = [23.83, 66.29, 297.5, 345.8, 418.6, 471.75, 559.86];
const TABLE_LEFT = 23.83;
const TABLE_RIGHT = 559.86;
const AMOUNT_COL = 5;
/** Left edge of column `i` (i = 0..6, where 6 is the table's right edge). */
const colX = (i: number): number => COLS[i]!;
const TABLE_TOP = 185.22;
const HEADER_BOTTOM = 235.05;
const ROW_BOTTOM = 281.89;
const TOTAL_BOTTOM = 320.88;
/**
 * Every bill has a Discount row between the item row and the Grand Total, the
 * same height as the Grand Total row (the client's layout). With no coupon it
 * shows 0.00. The Grand Total row and the footer notes sit below it.
 */
const DISCOUNT_ROW_HEIGHT = TOTAL_BOTTOM - ROW_BOTTOM;
/** Distance from the right end of a row label (Discount, Grand Total) to the Amount column's left edge. */
const LABEL_GAP = 9.4;
/** A long description is shrunk to fit its row, but never below this size. */
const MIN_CELL_FONT = 8;
/** Line height of cell text, as a multiple of its font size. */
const CELL_LINE_HEIGHT = 1.35;
/** Space kept free above and below wrapped cell text, in points. */
const CELL_PADDING = 8;
/** The narrow S.No header is set smaller than the other headers. */
const SNO_HEADER_SIZE = 9;

/**
 * Builds the Bill of Supply PDF for one order, entirely in memory.
 * Returns the bytes and a download file name; the caller streams them out.
 */
export async function buildBillOfSupplyPdf(
  orderId: string
): Promise<{ bytes: Uint8Array; fileName: string }> {
  const data = await loadBillData(orderId);
  const bytes = await renderBillOfSupplyPdf(data);
  return {
    bytes,
    fileName: buildBillOfSupplyDownloadFilename({
      billNumber: data.billNumber,
      childName: data.orderSession.childName,
      coverType: data.coverType,
      comicTitle: billTitle(data),
      orderId,
    }),
  };
}

export type BillData = Awaited<ReturnType<typeof loadBillData>>;

/** The title printed on the bill: the one saved when it was issued, else the book's current title. */
const billTitle = (data: BillData) =>
  (data.billBookTitle ?? data.orderSession.comic.title).trim();

/** Draws the bill from already-loaded data. Pure - no DB access. */
export async function renderBillOfSupplyPdf(data: BillData): Promise<Uint8Array> {
  // fontkit takes long to load and only drawing a bill needs it, so it is loaded here, not when the server starts.
  const { default: fontkit } = await import("@pdf-lib/fontkit");
  const pdf = await PDFDocument.create();
  pdf.registerFontkit(fontkit);
  pdf.setTitle(`Bill of Supply ${data.billNumber}`);
  pdf.setAuthor(SELLER_NAME);

  const customerText = [
    data.shippingName,
    data.shippingLine1,
    data.shippingLine2,
    data.shippingCity,
    data.shippingState,
    data.shippingZip,
    data.shippingPhone,
    data.orderSession.childName,
    billTitle(data),
  ].join(" ");
  const { regular, bold } = await embedFonts(pdf, DEVANAGARI.test(customerText));
  const logo = await pdf.embedPng(await readFile(path.join(ASSETS_DIR, "unilake-logo.png")));

  const page = pdf.addPage([PAGE_WIDTH, PAGE_HEIGHT]);

  // -- Logo: the wordmark on a rounded purple tile ----------------------------
  const tile = { x: 30.64, top: 23.26, width: 95.15, height: 36.23, radius: 9.74 };
  page.drawSvgPath(roundedRectPath(tile.width, tile.height, tile.radius), {
    x: tile.x,
    y: top(tile.top),
    color: LOGO_TILE_FILL,
  });
  // The wordmark file has a little transparent margin; it is placed so that its
  // visible part (83.5pt wide) sits where it does in the client's layout.
  const logoBox = { x: 25.14, top: 26.08, width: 100.7, height: 32.8 };
  page.drawImage(logo, {
    x: logoBox.x,
    y: top(logoBox.top + logoBox.height),
    width: logoBox.width,
    height: logoBox.height,
  });

  // -- Title ------------------------------------------------------------------
  const title = "Bill of Supply";
  const titleSize = 26.35;
  drawText(page, title, {
    x: 297.6 - textWidth(title, titleSize, bold) / 2,
    y: top(53.1),
    size: titleSize,
    fonts: bold,
  });

  // -- Billed By --------------------------------------------------------------
  const blockTop = 81.96;
  const leftX = 30.64;
  drawText(page, "Billed By", { x: leftX, y: top(blockTop), size: BODY_SIZE, fonts: regular });
  drawText(page, SELLER_NAME, {
    x: leftX,
    y: top(blockTop + LINE_GAP),
    size: BODY_SIZE,
    fonts: bold,
  });
  SELLER_LINES.forEach((line, i) =>
    drawText(page, line, {
      x: leftX,
      y: top(blockTop + LINE_GAP * (i + 2)),
      size: BODY_SIZE,
      fonts: regular,
    })
  );

  // -- Billed To --------------------------------------------------------------
  // Name, then the address wrapped to the column, then the phone - the phone
  // sits on the seller's phone line unless the address runs past it.
  const toX = 193.01;
  const toWidth = 155;
  const addressText = [
    data.shippingLine1,
    data.shippingLine2,
    [data.shippingCity, data.shippingZip].filter(Boolean).join(" - "),
    data.shippingState,
  ]
    .filter((part) => part && part.trim())
    .join(", ");

  const toLines = [
    ...wrapText(data.shippingName ?? "", toWidth, BODY_SIZE, regular),
    ...wrapText(addressText, toWidth, BODY_SIZE, regular),
  ];

  drawText(page, "Billed To", { x: toX, y: top(blockTop), size: BODY_SIZE, fonts: regular });
  toLines.forEach((line, i) =>
    drawText(page, line, {
      x: toX,
      y: top(blockTop + LINE_GAP * (i + 1)),
      size: BODY_SIZE,
      fonts: regular,
    })
  );

  if (data.shippingPhone) {
    const phoneLine = Math.max(SELLER_LINES.length + 1, toLines.length + 1);
    drawText(page, data.shippingPhone, {
      x: toX,
      y: top(blockTop + LINE_GAP * phoneLine),
      size: BODY_SIZE,
      fonts: regular,
    });
  }

  // -- Bill details (right column) --------------------------------------------
  const labelX = 359.3;
  const valueX = 451.8;
  const valueWidth = TABLE_RIGHT - valueX;

  drawText(page, "Unique Serial", { x: labelX, y: top(blockTop), size: BODY_SIZE, fonts: regular });
  drawText(page, "No:", { x: labelX + 3.1, y: top(blockTop + LINE_GAP), size: BODY_SIZE, fonts: regular });
  drawText(page, `#${data.billNumber}`, { x: valueX, y: top(blockTop), size: BODY_SIZE, fonts: regular });

  drawText(page, "Date of Issue:", { x: labelX, y: top(blockTop + 45), size: BODY_SIZE, fonts: regular });
  drawText(page, formatIssueDate(data.billIssuedAt), {
    x: valueX,
    y: top(blockTop + 45),
    size: BODY_SIZE,
    fonts: regular,
  });

  drawText(page, "Place of Supply:", { x: labelX, y: top(blockTop + 75), size: BODY_SIZE, fonts: regular });
  wrapText(data.shippingState ?? "", valueWidth, BODY_SIZE, regular).forEach((line, i) =>
    drawText(page, line, {
      x: valueX,
      y: top(blockTop + 75 + LINE_GAP * i),
      size: BODY_SIZE,
      fonts: regular,
    })
  );

  // -- Table ------------------------------------------------------------------
  drawTable(page, data, { regular, bold });

  // -- Footer notes -----------------------------------------------------------
  const footerTop =
    TOTAL_BOTTOM + DISCOUNT_ROW_HEIGHT * (1 + previewBillRows(data).length) + 16.3;
  const noteSize = 10.5;
  wrapText(
    "Declaration: We declare that the goods sold are intended for end user consumption and not for resale.",
    270,
    noteSize,
    regular
  ).forEach((line, i) =>
    drawText(page, line, { x: 23.08, y: top(footerTop + 15 * i), size: noteSize, fonts: regular })
  );

  wrapText(
    "* This is a computer generated bill and does not require a physical signature",
    240,
    11.3,
    regular
  ).forEach((line, i) =>
    drawText(page, line, { x: 321.57, y: top(footerTop + 0.65 + 16.5 * i), size: 11.3, fonts: regular })
  );

  return pdf.save();
}

function drawTable(
  page: PDFPage,
  data: BillData,
  fonts: { regular: Fonts; bold: Fonts }
) {
  const left = TABLE_LEFT;
  const right = TABLE_RIGHT;
  const border = { thickness: 1.5, color: BLACK };

  // The discount row sits above the Grand Total; it is there with or without a coupon.
  const hasCoupon = data.discountAmount.gt(0);
  const discountBottom = ROW_BOTTOM + DISCOUNT_ROW_HEIGHT;
  // A book bought with a paid preview has more rows before the total.
  const previewRows = previewBillRows(data);
  const extraHeight = previewRows.length * DISCOUNT_ROW_HEIGHT;
  const totalTop = discountBottom + extraHeight;
  const totalBottom = TOTAL_BOTTOM + DISCOUNT_ROW_HEIGHT + extraHeight;

  // Header band.
  page.drawRectangle({
    x: left,
    y: top(HEADER_BOTTOM),
    width: right - left,
    height: HEADER_BOTTOM - TABLE_TOP,
    color: HEADER_FILL,
  });

  // Outer frame and horizontal rules.
  page.drawRectangle({
    x: left,
    y: top(totalBottom),
    width: right - left,
    height: totalBottom - TABLE_TOP,
    borderWidth: border.thickness,
    borderColor: BLACK,
  });
  const previewRowBottoms = previewRows.map(
    (_, i) => discountBottom + DISCOUNT_ROW_HEIGHT * (i + 1)
  );
  for (const y of [HEADER_BOTTOM, ROW_BOTTOM, discountBottom, ...previewRowBottoms]) {
    page.drawLine({ start: { x: left, y: top(y) }, end: { x: right, y: top(y) }, ...border });
  }

  // Column dividers run through header + item row; only the Amount divider
  // continues through the Grand Total row.
  COLS.slice(1, -1).forEach((x, i) => {
    const isAmountEdge = i + 1 === AMOUNT_COL;
    page.drawLine({
      start: { x, y: top(TABLE_TOP) },
      end: { x, y: top(isAmountEdge ? totalBottom : ROW_BOTTOM) },
      ...border,
    });
  });

  const size = 11.25;
  const amount = formatRupees(data.amount);
  // The item row shows the price before the coupon; the Grand Total is what was paid.
  const itemAmount = hasCoupon || previewRows.length > 0
    ? formatRupees(data.listAmount ?? data.amount.plus(data.discountAmount))
    : amount;

  /**
   * Centres text in a cell, vertically and horizontally. Text with spaces
   * wraps; a single token (an amount, a code) is shrunk to fit instead, so
   * "₹1,50,000.00" never splits across lines in the narrow Rate column.
   */
  const cell = (
    col: number,
    rowTop: number,
    rowBottom: number,
    text: string,
    cellFonts: Fonts,
    color = BLACK,
    baseSize = size
  ) => {
    const x0 = colX(col);
    const x1 = colX(col + 1);
    const maxWidth = x1 - x0 - 10;

    const isSingleToken = !/\s/.test(text.trim());
    let fitted = isSingleToken
      ? Math.min(baseSize, (maxWidth / textWidth(text, baseSize, cellFonts)) * baseSize)
      : baseSize;
    let lines = isSingleToken ? [text] : wrapText(text, maxWidth, fitted, cellFonts);
    // Text that still does not fit at the smallest size is cut short with "…"
    // instead of running over the row's border.
    const ellipsize = (line: string) => {
      let body = line.replace(/…$/, "");
      while (body.length > 1 && textWidth(`${body}…`, fitted, cellFonts) > maxWidth) {
        body = body.slice(0, -1).trimEnd();
      }
      return `${body}…`;
    };
    if (isSingleToken && fitted < MIN_CELL_FONT) {
      fitted = MIN_CELL_FONT;
      lines = [ellipsize(text)];
    }
    // A long description wraps onto more lines; if they would not fit the row, the
    // text is made smaller until they do (down to MIN_CELL_FONT).
    while (
      !isSingleToken &&
      fitted > MIN_CELL_FONT &&
      lines.length * fitted * CELL_LINE_HEIGHT > rowBottom - rowTop - CELL_PADDING
    ) {
      fitted -= 0.5;
      lines = wrapText(text, maxWidth, fitted, cellFonts);
    }
    const maxLines = Math.max(
      1,
      Math.floor((rowBottom - rowTop - CELL_PADDING) / (fitted * CELL_LINE_HEIGHT))
    );
    if (!isSingleToken && lines.length > maxLines) {
      lines = [...lines.slice(0, maxLines - 1), ellipsize(lines[maxLines - 1]!)];
    }

    const lineHeight = fitted * CELL_LINE_HEIGHT;
    const blockHeight = lines.length * lineHeight;
    const firstBaseline =
      rowTop + (rowBottom - rowTop - blockHeight) / 2 + fitted;

    lines.forEach((line, i) =>
      drawText(page, line, {
        x: x0 + (x1 - x0 - textWidth(line, fitted, cellFonts)) / 2,
        y: top(firstBaseline + lineHeight * i),
        size: fitted,
        fonts: cellFonts,
        color,
      })
    );
  };

  // Header - bold where the sample is bold (S.No, HSN, Amount); S.No is set smaller.
  const headers: [string, Fonts, number?][] = [
    ["S.No", fonts.bold, SNO_HEADER_SIZE],
    ["Description", fonts.regular],
    ["HSN", fonts.bold],
    ["Rate", fonts.regular],
    ["QTY.", fonts.regular],
    ["Amount", fonts.bold],
  ];
  headers.forEach(([text, f, headerSize], col) =>
    cell(col, TABLE_TOP, HEADER_BOTTOM, text, f, WHITE, headerSize)
  );

  // The single line item, described as "<kid name>_Book_<book title>": the
  // client's format, for example "Anuj_Book_Alphabet Train".
  const childName = data.orderSession.childName?.trim() || "Child";
  const bookTitle = billTitle(data);
  const row = ["1", `${childName}_Book_${bookTitle}`, HSN_CODE, itemAmount, "1", itemAmount];
  row.forEach((text, col) => cell(col, HEADER_BOTTOM, ROW_BOTTOM, text, fonts.regular));

  // Discount - always shown, never with the coupon code. Same look as the Grand
  // Total row: the label right-aligned against the Amount column, the discount in
  // it ("-" in front when there is one, plain 0.00 when there is none).
  const drawDiscountRow = () => {
    const discountLabel = "Discount";
    drawText(page, discountLabel, {
      x: colX(AMOUNT_COL) - LABEL_GAP - textWidth(discountLabel, size, fonts.regular),
      y: top((ROW_BOTTOM + discountBottom) / 2 + size / 3),
      size,
      fonts: fonts.regular,
    });
    cell(
      AMOUNT_COL,
      ROW_BOTTOM,
      discountBottom,
      `${hasCoupon ? "-" : ""}${formatRupees(data.discountAmount)}`,
      fonts.regular
    );
  };
  drawDiscountRow();

  previewRows.forEach(([rowLabel, text], i) => {
    const rowTop = discountBottom + DISCOUNT_ROW_HEIGHT * i;
    drawText(page, rowLabel, {
      x: colX(AMOUNT_COL) - LABEL_GAP - textWidth(rowLabel, size, fonts.regular),
      y: top(rowTop + DISCOUNT_ROW_HEIGHT / 2 + size / 3),
      size,
      fonts: fonts.regular,
    });
    cell(AMOUNT_COL, rowTop, rowTop + DISCOUNT_ROW_HEIGHT, text, fonts.regular);
  });

  // Grand Total - label right-aligned against the Amount column.
  const label = previewRows.length > 0 ? "Amount Paid Now" : "Grand Total";
  drawText(page, label, {
    x: colX(AMOUNT_COL) - LABEL_GAP - textWidth(label, size, fonts.regular),
    y: top((totalTop + totalBottom) / 2 + size / 3),
    size,
    fonts: fonts.regular,
  });
  cell(AMOUNT_COL, totalTop, totalBottom, amount, fonts.regular);
}

/** The rows a paid preview adds between the discount and the total; none on any other bill. */
function previewBillRows(data: BillData): [string, string][] {
  if (!data.previewAdvance?.gt(0)) return [];
  const rows: [string, string][] = [];
  if (data.previewDiscount.gt(0)) {
    rows.push(["Preview Discount", `-${formatRupees(data.previewDiscount)}`]);
  }
  rows.push(["Book Value", formatRupees(data.amount.plus(data.previewAdvance))]);
  rows.push(["Less Advance Received", `-${formatRupees(data.previewAdvance)}`]);
  return rows;
}

// ============================================================
// 3. PREVIEW FEE INVOICE
// ============================================================
// Issued only when the book was not bought: the fee is then a supply of its own. A series of its
// own, apart from the Bills of Supply.

export async function assignPreviewInvoiceNumber(
  tx: Prisma.TransactionClient,
  issuedAt: Date
): Promise<string> {
  const financialYear = financialYearOf(issuedAt);
  const [counter] = await tx.$queryRaw<{ lastSerial: number }[]>`
    INSERT INTO "preview_invoice_counters" ("financialYear", "lastSerial", "updatedAt")
    VALUES (${financialYear}, 1, NOW())
    ON CONFLICT ("financialYear")
    DO UPDATE SET "lastSerial" = "preview_invoice_counters"."lastSerial" + 1, "updatedAt" = NOW()
    RETURNING "lastSerial"
  `;
  if (!counter) {
    throw new Error(`Invoice counter returned no row for FY ${financialYear}`);
  }
  const yy = String(financialYear % 100).padStart(2, "0");
  return `${PREVIEW_INVOICE_PREFIX}-${yy}-${String(counter.lastSerial).padStart(5, "0")}`;
}

/** Who may download an invoice is checked by the caller; only a lapsed purchase has one. */
export async function loadPreviewInvoice(paidPreviewId: string) {
  const row = await prisma.paidPreview.findUnique({
    where: { id: paidPreviewId },
    select: {
      userId: true,
      status: true,
      fee: true,
      paidAt: true,
      invoiceNumber: true,
      invoiceIssuedAt: true,
      invoiceGstin: true,
      invoiceSacCode: true,
      invoiceGstRate: true,
      buyerName: true,
      buyerState: true,
      orderSession: { select: { comic: { select: { title: true } } } },
    },
  });
  if (!row) throw new NotFoundError("Invoice not found");
  if (row.status !== "LAPSED" || !row.invoiceNumber || !row.invoiceIssuedAt) {
    throw new ConflictError("There is no invoice for this preview fee.");
  }
  // A buyer who gave no delivery details is billed under the name of the account.
  const accountName = row.buyerName
    ? null
    : (await prisma.user.findUnique({ where: { id: row.userId }, select: { name: true } }))?.name;
  return {
    ...row,
    buyerName: row.buyerName || accountName || null,
    invoiceNumber: row.invoiceNumber,
    invoiceIssuedAt: row.invoiceIssuedAt,
  };
}

export type PreviewInvoiceData = Awaited<ReturnType<typeof loadPreviewInvoice>>;

/** The printed lines of an invoice or receipt, as [label, value]. Pure. */
export function previewInvoiceLines(data: PreviewInvoiceData) {
  const title = data.invoiceGstin ? "Tax Invoice" : "Receipt";
  const seller = [
    ...SELLER_LINES.filter((line) => !line.startsWith("GSTIN:")),
    ...(data.invoiceGstin ? [`GSTIN: ${data.invoiceGstin}`] : []),
  ];
  const amounts: [string, string][] = [];
  if (data.invoiceGstin && data.invoiceGstRate) {
    const tax = splitInclusiveTax(data.fee, data.invoiceGstRate, data.buyerState);
    amounts.push(["Taxable value", formatRupees(tax.taxable)]);
    for (const line of tax.lines) amounts.push([line.label, formatRupees(line.amount)]);
  }
  amounts.push(["Total", formatRupees(data.fee)]);
  return { title, seller, amounts };
}

/** The place of supply line. An unknown state is taxed as the seller's state, and says so. */
export function previewPlaceOfSupply(buyerState: string | null): string {
  return buyerState?.trim()
    ? `Place of Supply: ${buyerState.trim()}`
    : "Place of Supply: not given (treated as Uttar Pradesh)";
}

export async function renderPreviewInvoicePdf(data: PreviewInvoiceData): Promise<Uint8Array> {
  // Loaded here, not when the server starts (see renderBillOfSupplyPdf).
  const { default: fontkit } = await import("@pdf-lib/fontkit");
  const pdf = await PDFDocument.create();
  pdf.registerFontkit(fontkit);
  const { title, seller, amounts } = previewInvoiceLines(data);
  pdf.setTitle(`${title} ${data.invoiceNumber}`);
  pdf.setAuthor(SELLER_NAME);
  const bookTitle = data.orderSession.comic.title.trim();
  const { regular, bold } = await embedFonts(
    pdf,
    DEVANAGARI.test([data.buyerName, data.buyerState, bookTitle].join(" "))
  );
  const page = pdf.addPage([PAGE_WIDTH, PAGE_HEIGHT]);
  let y = 60;
  const write = (text: string, fonts: Fonts, size = BODY_SIZE) => {
    for (const line of wrapText(text, TABLE_RIGHT - TABLE_LEFT, size, fonts)) {
      drawText(page, line, { x: TABLE_LEFT, y: top(y), size, fonts });
      y += Math.max(LINE_GAP, size * CELL_LINE_HEIGHT);
    }
  };
  write(title, bold, 22);
  y += 10;
  write(SELLER_NAME, bold);
  for (const line of seller) write(line, regular);
  y += LINE_GAP;
  write(`No: ${data.invoiceNumber}`, regular);
  write(`Date of Issue: ${formatIssueDate(data.invoiceIssuedAt)}`, regular);
  if (data.paidAt) write(`Payment received: ${formatIssueDate(data.paidAt)}`, regular);
  if (data.buyerName) write(`Billed To: ${data.buyerName}`, regular);
  write(previewPlaceOfSupply(data.buyerState), regular);
  y += LINE_GAP;
  write(`Online preview of the personalised book "${bookTitle}"`, bold);
  if (data.invoiceGstin && data.invoiceSacCode) write(`SAC: ${data.invoiceSacCode}`, regular);
  y += LINE_GAP;
  for (const [label, value] of amounts) {
    write(`${label}: ${value}`, label === "Total" ? bold : regular);
  }
  y += LINE_GAP;
  write("* This is a computer generated document and does not require a physical signature", regular);
  return pdf.save();
}

export async function buildPreviewInvoicePdf(
  paidPreviewId: string
): Promise<{ bytes: Uint8Array; fileName: string }> {
  const data = await loadPreviewInvoice(paidPreviewId);
  return { bytes: await renderPreviewInvoicePdf(data), fileName: `${data.invoiceNumber}.pdf` };
}

/** SVG path for a w×h rounded rectangle, origin at its top-left corner. */
function roundedRectPath(w: number, h: number, r: number): string {
  return [
    `M ${r} 0`,
    `H ${w - r}`,
    `Q ${w} 0 ${w} ${r}`,
    `V ${h - r}`,
    `Q ${w} ${h} ${w - r} ${h}`,
    `H ${r}`,
    `Q 0 ${h} 0 ${h - r}`,
    `V ${r}`,
    `Q 0 0 ${r} 0`,
    "Z",
  ].join(" ");
}
