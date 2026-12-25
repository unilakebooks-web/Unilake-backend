// src/services/billing/pdf/renderBillingPdf.ts
//
// Draws the billing documents (Bill of Supply with and without an advance, Receipt Voucher, Tax
// Invoice, Refund Voucher, Credit Note) as one A4 page each. Pure: no database, no network, no
// clock. The caller gives every value, already worked out, as strings and dates.
//
// Layout: measured from the approved document images (1129 x 1600 px for A4). Every position below
// is written in image pixels and converted to points by `px` and `py`, so it can be checked against
// the images directly. pdf-lib's y axis runs UP from the bottom edge, so `top()` converts a distance
// from the top of the page.
//
// What the caller puts in `BillingPdfInput.description`:
//   BOS, RV, RFV, CN  the child's name (the item line is built from it)
//   INV               the book's name as shown on the invoice
// Amounts are decimal strings ("1049.00"); a discount or advance may be given with or without a
// minus sign, the layout always prints it as a deduction.

import { PDFDocument, rgb, type PDFPage } from "pdf-lib";
import type { BillingDocType, BillingPdfInput } from "../billingTypes.js";
import { moneyToPaise } from "../taxMath.js";
import {
  BLACK,
  WHITE,
  drawText,
  embedFonts,
  ellipsize,
  formatDate,
  formatDeduction,
  formatMoney,
  formatSignedMoney,
  isZeroMoney,
  loadLogoBytes,
  textWidth,
  wrapText,
  type Fonts,
} from "./pdfKit.js";
import {
  BOOK_LINE,
  CURRENCY_PREFIX,
  BOS_DECLARATION,
  CN_LINE,
  CN_NOTE,
  DOCUMENT_FOOTER,
  DOCUMENT_TITLE,
  INV_LINE,
  INV_SETTLED_NOTE,
  REVERSE_CHARGE_LINE,
  RFV_LINE,
  RV_ADJUST_NOTE,
  RV_LINE,
  SELLER_NAME,
  SELLER_PRINT_LINES,
} from "./billingPdfText.js";

// -- Page and units ----------------------------------------------------------

const PAGE_WIDTH = 595.28;
const PAGE_HEIGHT = 841.89;
const IMAGE_WIDTH = 1129;
const IMAGE_HEIGHT = 1600;
const px = (x: number) => (x * PAGE_WIDTH) / IMAGE_WIDTH;
const py = (y: number) => (y * PAGE_HEIGHT) / IMAGE_HEIGHT;
const top = (fromTop: number) => PAGE_HEIGHT - fromTop;

const HEADER_FILL = rgb(0.133, 0.133, 0.133);
const TOTAL_FILL = rgb(0.886, 0.886, 0.886);
const LOGO_TILE_FILL = rgb(0.549, 0.2, 0.49);

const BODY_SIZE = 10.8;
const LINE_GAP = 15;
const CELL_SIZE = 11.25;
const SNO_HEADER_SIZE = 9;
const NOTE_SIZE = 10.4;
const MIN_CELL_FONT = 8;
const CELL_LINE_HEIGHT = 1.35;
const CELL_PADDING = 11.2;
const MAX_CELL_LINES = 6;
const MAX_ADDRESS_LINES = 12;
const LABEL_GAP = px(8);
const BORDER = { thickness: 1.5, color: BLACK };

// -- Header block ------------------------------------------------------------
const BLOCK_TOP = 83.5;
const LEFT_X = 30.64;
const MIDDLE_X = 193.01;
const MIDDLE_WIDTH = 155;
const LABEL_X = px(681);
const VALUE_X = px(856);
const RIGHT_EDGE = px(1059);
const DETAIL_STEP = 30;

// -- Table geometry ----------------------------------------------------------
const TABLE_TOP_MIN = py(508.5);
const HEADER_HEIGHT = py(52);
const ROW_HEIGHT = py(51.5);
/** Column edges in image pixels. "Rate / QTY." tables (BOS, INV, CN) and "GST Rate" tables (RV, RFV). */
const COLS_RATE = [41, 121.5, 560, 652, 790, 891, 1058.5].map(px);
const COLS_VOUCHER = [41, 121.5, 659, 750, 891, 1058.5].map(px);
const TABLE_LEFT = COLS_RATE[0]!;
const TABLE_RIGHT = COLS_RATE[COLS_RATE.length - 1]!;

type Align = "left" | "right";

type DetailRow = [label: string, value: string];

type SummaryRow = {
  label: string;
  value: string;
  /** Grey fill, bold label and value. */
  total?: boolean;
  boldLabel?: boolean;
  /** Row height in image pixels; the standard row height when absent. */
  heightPx?: number;
};

type Footer = {
  /** Distance from the table bottom to the first footer baseline, in image pixels. */
  gap: number;
  /** `gapBefore`: distance from the previous baseline, in image pixels, where a blank line is wanted. */
  left: { text: string; gapBefore?: number }[];
  /** Wrap width of the left lines, in points. */
  leftWidth: number;
  rightAlign: Align;
  rightX: number;
  rightWidth: number;
};

type Spec = {
  partyTitle: string;
  /** Party block shows the address (BOS, CN) or only the state (RV, INV, RFV). */
  partyAddress: boolean;
  details: DetailRow[];
  headers: { text: string; bold: boolean }[];
  cols: number[];
  item: string[];
  summary: SummaryRow[];
  footer: Footer;
};

// A place with no GST code (a delivery state typed in words we do not know) is printed as written, without brackets.
const place = (input: BillingPdfInput) =>
  input.placeOfSupply.stateCode
    ? `${input.placeOfSupply.stateName} (${input.placeOfSupply.stateCode})`
    : input.placeOfSupply.stateName;

function requireField<T>(
  value: T | undefined,
  name: string,
  docType: BillingDocType
): T {
  if (value === undefined) throw new Error(`${docType} needs ${name}`);
  return value;
}

function buildSpec(input: BillingPdfInput): Spec {
  const money = formatMoney;
  const { docType } = input;
  const rate = money(input.rate ?? input.amount);
  const optionalLine = (text: string, gapBefore?: number) => ({
    text,
    gapBefore,
  });

  switch (docType) {
    case "BOS": {
      const withAdvance = input.advanceRefSerial !== undefined;
      const details: DetailRow[] = [
        ["Unique Serial No:", input.serial],
        ["Date of Issue:", formatDate(input.issueDate)],
        ["Place of Supply:", place(input)],
      ];
      const discountText =
        input.discount === undefined || isZeroMoney(input.discount)
          ? money("0.00")
          : formatDeduction(input.discount);
      const summary: SummaryRow[] = [
        { label: "Discount", value: discountText, heightPx: 44.5 },
        withAdvance
          ? { label: "Grand Total", value: money(input.grandTotal) }
          : {
              label: "Grand Total",
              value: money(input.grandTotal),
              total: true,
              boldLabel: true,
            },
      ];
      if (withAdvance) {
        details.push(["Advance Ref No:", input.advanceRefSerial!]);
        summary.push(
          {
            label: "Less: Advance",
            value: formatDeduction(
              requireField(input.lessAdvance, "lessAdvance", docType)
            ),
          },
          {
            label: "Balance Payable",
            value: money(
              requireField(input.balancePayable, "balancePayable", docType)
            ),
            total: true,
            boldLabel: true,
          }
        );
      }
      return {
        partyTitle: "Billed To",
        partyAddress: true,
        details,
        headers: [
          { text: "S.No", bold: true },
          { text: "Description", bold: false },
          { text: "HSN", bold: true },
          { text: "Rate", bold: false },
          { text: "QTY.", bold: false },
          { text: "Amount", bold: true },
        ],
        cols: COLS_RATE,
        item: [
          "1",
          BOOK_LINE(input.description),
          input.hsnOrSac,
          rate,
          String(input.quantity),
          money(input.amount),
        ],
        summary,
        footer: {
          gap: 26,
          left: [optionalLine(BOS_DECLARATION)],
          leftWidth: 262,
          rightAlign: "left",
          rightX: px(610),
          rightWidth: 222,
        },
      };
    }

    case "RV":
      return {
        partyTitle: "Received From",
        partyAddress: false,
        details: [
          ["Voucher No:", input.serial],
          ["Date of Issue:", formatDate(input.issueDate)],
          ["Place of Supply:", place(input)],
          [
            "Offer Valid Till:",
            formatDate(
              requireField(input.offerValidTill, "offerValidTill", docType)
            ),
          ],
        ],
        headers: [
          { text: "S.No", bold: true },
          { text: "Description", bold: true },
          { text: "HSN", bold: true },
          { text: "GST Rate", bold: true },
          { text: "Amount", bold: false },
        ],
        cols: COLS_VOUCHER,
        item: [
          "1",
          RV_LINE(input.description),
          input.hsnOrSac,
          "Exempt",
          money(input.amount),
        ],
        summary: [
          { label: "Tax Amount (CGST/SGST/IGST)", value: money("0.00") },
          {
            label: "Total Advance Received",
            value: money(input.grandTotal),
            total: true,
            boldLabel: true,
          },
        ],
        footer: {
          gap: 65,
          left: [
            optionalLine(REVERSE_CHARGE_LINE),
            ...(input.paymentRef
              ? [optionalLine(`Payment Ref: ${input.paymentRef}`, 55)]
              : []),
            optionalLine(RV_ADJUST_NOTE, 55),
          ],
          leftWidth: 256,
          rightAlign: "right",
          rightX: px(550),
          rightWidth: RIGHT_EDGE - px(550),
        },
      };

    case "INV": {
      const advanceSerial = requireField(
        input.advanceRefSerial,
        "advanceRefSerial",
        docType
      );
      const summary: SummaryRow[] = [];
      if (input.taxableValue !== undefined) {
        summary.push({
          label: "Taxable Value",
          value: money(input.taxableValue),
        });
      }
      if (input.cgst !== undefined) {
        summary.push({ label: "CGST 9% (UP - 09)", value: money(input.cgst) });
      }
      if (input.sgst !== undefined) {
        summary.push({ label: "SGST 9% (UP - 09)", value: money(input.sgst) });
      }
      if (input.igst !== undefined) {
        summary.push({
          label: "IGST 18% (Inter-State)",
          value: money(input.igst),
        });
      }
      // The round off row is there only when it is not 0.00.
      if (input.roundOff !== undefined && !isZeroMoney(input.roundOff)) {
        summary.push({
          label: "Round Off",
          value: formatSignedMoney(input.roundOff),
        });
      }
      summary.push({
        label: "Grand Total",
        value: money(input.grandTotal),
        total: true,
        boldLabel: true,
      });
      const taxable = money(input.taxableValue ?? input.amount);
      return {
        partyTitle: "Billed To",
        partyAddress: false,
        details: [
          ["Invoice No:", input.serial],
          ["Date of Issue:", formatDate(input.issueDate)],
          ["Place of Supply:", place(input)],
          ["Advance Ref No:", advanceSerial],
          [
            "Advance Date:",
            formatDate(requireField(input.advanceDate, "advanceDate", docType)),
          ],
        ],
        headers: [
          { text: "S.No", bold: true },
          { text: "Description", bold: false },
          { text: "SAC", bold: false },
          { text: "Rate", bold: false },
          { text: "QTY.", bold: false },
          { text: "Amount", bold: true },
        ],
        cols: COLS_RATE,
        item: [
          "1",
          INV_LINE(input.description),
          input.hsnOrSac,
          taxable,
          String(input.quantity),
          taxable,
        ],
        summary,
        footer: {
          gap: 50,
          left: [
            optionalLine(REVERSE_CHARGE_LINE),
            optionalLine(INV_SETTLED_NOTE(advanceSerial)),
          ],
          leftWidth: 282,
          rightAlign: "right",
          rightX: px(610),
          rightWidth: RIGHT_EDGE - px(610),
        },
      };
    }

    case "RFV": {
      const refund = money(input.refundAmount ?? input.grandTotal);
      return {
        partyTitle: "Refunded To",
        partyAddress: false,
        details: [
          ["Voucher No:", input.serial],
          ["Date of Issue:", formatDate(input.issueDate)],
          ["Place of Supply:", place(input)],
          [
            "Orig. RV No:",
            requireField(input.originalSerial, "originalSerial", docType),
          ],
          [
            "Orig. RV Date:",
            formatDate(
              requireField(input.originalDate, "originalDate", docType)
            ),
          ],
        ],
        headers: [
          { text: "S.No", bold: true },
          { text: "Description", bold: true },
          { text: "HSN", bold: true },
          { text: "GST Rate", bold: true },
          { text: "Amount", bold: false },
        ],
        cols: COLS_VOUCHER,
        item: [
          "1",
          RFV_LINE(input.description),
          input.hsnOrSac,
          "Exempt",
          money(input.amount),
        ],
        summary: [
          { label: "Tax Amount (CGST/SGST/IGST)", value: money("0.00") },
          {
            label: "Total Refund Made",
            value: refund,
            total: true,
            boldLabel: true,
          },
        ],
        footer: {
          gap: 64,
          left: [
            optionalLine(REVERSE_CHARGE_LINE),
            ...(input.paymentRef
              ? [optionalLine(`Refund Ref: ${input.paymentRef}`, 55)]
              : []),
            ...(input.reason
              ? [optionalLine(`Reason: ${input.reason}`, 55)]
              : []),
          ],
          leftWidth: 270,
          rightAlign: "right",
          rightX: px(550),
          rightWidth: RIGHT_EDGE - px(550),
        },
      };
    }

    case "CN": {
      const refund = money(input.refundAmount ?? input.grandTotal);
      // A refund of less than the bill says so on the item line; the approved wording is for a full refund.
      const partial =
        moneyToPaise(input.refundAmount ?? input.grandTotal) !==
        moneyToPaise(input.amount);
      return {
        partyTitle: "Billed To",
        partyAddress: true,
        details: [
          ["Credit Note No:", input.serial],
          ["Date of Issue:", formatDate(input.issueDate)],
          ["Place of Supply:", place(input)],
          [
            "Orig. BOS No:",
            requireField(input.originalSerial, "originalSerial", docType),
          ],
          [
            "Orig. BOS Date:",
            formatDate(
              requireField(input.originalDate, "originalDate", docType)
            ),
          ],
        ],
        headers: [
          { text: "S.No", bold: true },
          { text: "Description", bold: false },
          { text: "HSN", bold: true },
          { text: "Rate", bold: false },
          { text: "QTY.", bold: false },
          { text: "Amount", bold: true },
        ],
        cols: COLS_RATE,
        item: [
          "1",
          CN_LINE(input.description, partial),
          input.hsnOrSac,
          rate,
          String(input.quantity),
          money(input.amount),
        ],
        summary: [
          { label: "GST Rate / Tax (Exempt Supply)", value: money("0.00") },
          {
            label: "Total Credit / Refund",
            value: refund,
            total: true,
            boldLabel: true,
          },
        ],
        footer: {
          gap: 26,
          left: [
            ...(input.paymentRef
              ? [optionalLine(`Refund Ref: ${input.paymentRef}`)]
              : []),
            ...(input.reason ? [optionalLine(`Reason: ${input.reason}`)] : []),
            optionalLine(CN_NOTE),
          ],
          leftWidth: 256,
          rightAlign: "left",
          rightX: px(569),
          rightWidth: RIGHT_EDGE - px(569),
        },
      };
    }
  }
}

// -- Cell text ---------------------------------------------------------------

type CellText = { lines: string[]; size: number };

/**
 * Fits text into a cell. A single token (an amount, a code) shrinks to fit its column, down to a
 * minimum size and then cut short with an ellipsis; text with spaces wraps, and is cut short with
 * an ellipsis only past `MAX_CELL_LINES` lines.
 */
function fitCell(
  text: string,
  columnWidth: number,
  fonts: Fonts,
  baseSize: number
): CellText {
  const maxWidth = columnWidth - 10;
  if (!/\s/.test(text.trim())) {
    const fitted = Math.min(
      baseSize,
      (maxWidth / textWidth(text, baseSize, fonts)) * baseSize
    );
    if (fitted >= MIN_CELL_FONT) return { lines: [text], size: fitted };
    return {
      lines: [ellipsize(text, maxWidth, MIN_CELL_FONT, fonts)],
      size: MIN_CELL_FONT,
    };
  }
  let lines = wrapText(text, maxWidth, baseSize, fonts);
  if (lines.length > MAX_CELL_LINES) {
    lines = [
      ...lines.slice(0, MAX_CELL_LINES - 1),
      ellipsize(
        lines.slice(MAX_CELL_LINES - 1).join(" "),
        maxWidth,
        baseSize,
        fonts
      ),
    ];
  }
  return { lines, size: baseSize };
}

const cellHeight = (cell: CellText) =>
  Math.max(
    ROW_HEIGHT,
    cell.lines.length * cell.size * CELL_LINE_HEIGHT + CELL_PADDING
  );

function drawCentered(
  page: PDFPage,
  cell: CellText,
  x0: number,
  x1: number,
  rowTop: number,
  rowBottom: number,
  fonts: Fonts,
  color = BLACK
) {
  const lineHeight = cell.size * CELL_LINE_HEIGHT;
  const block = cell.lines.length * lineHeight;
  const firstBaseline = rowTop + (rowBottom - rowTop - block) / 2 + cell.size;
  cell.lines.forEach((line, i) =>
    drawText(page, line, {
      x: x0 + (x1 - x0 - textWidth(line, cell.size, fonts)) / 2,
      y: top(firstBaseline + lineHeight * i),
      size: cell.size,
      fonts,
      color,
    })
  );
}

// -- Rendering ---------------------------------------------------------------

/** Everything printed that could fall outside WinAnsi, to choose between Helvetica and the Noto fonts. */
function printedText(input: BillingPdfInput): string {
  return [
    input.customer.name,
    ...input.customer.addressLines,
    input.customer.stateName,
    input.customer.contact,
    input.description,
    input.placeOfSupply.stateName,
    input.reason ?? "",
    input.paymentRef ?? "",
    input.serial,
    input.advanceRefSerial ?? "",
    input.originalSerial ?? "",
    input.hsnOrSac,
    CURRENCY_PREFIX,
  ].join(" ");
}

/** Draws one billing document. Returns the PDF bytes. */
export async function renderBillingPdf(
  input: BillingPdfInput
): Promise<Uint8Array> {
  const spec = buildSpec(input);
  const pdf = await PDFDocument.create();
  pdf.setTitle(`${DOCUMENT_TITLE[input.docType]} ${input.serial}`);
  pdf.setAuthor(SELLER_NAME);
  // The files are archived, so the creation date is the document's issue date, not the render time.
  pdf.setCreationDate(input.issueDate);
  pdf.setModificationDate(input.issueDate);

  const { regular, bold } = await embedFonts(pdf, printedText(input));
  const logo = await pdf.embedPng(await loadLogoBytes());
  const page = pdf.addPage([PAGE_WIDTH, PAGE_HEIGHT]);

  drawLogo(page, logo);

  // Title, centred on the page.
  const title = DOCUMENT_TITLE[input.docType];
  const titleSize = 20.3;
  drawText(page, title, {
    x: px(565) - textWidth(title, titleSize, bold) / 2,
    y: top(py(108)),
    size: titleSize,
    fonts: bold,
  });

  // Billed By.
  drawText(page, "Billed By", {
    x: LEFT_X,
    y: top(BLOCK_TOP),
    size: BODY_SIZE,
    fonts: regular,
  });
  drawText(page, SELLER_NAME, {
    x: LEFT_X,
    y: top(BLOCK_TOP + LINE_GAP),
    size: BODY_SIZE,
    fonts: bold,
  });
  SELLER_PRINT_LINES.forEach((line, i) =>
    drawText(page, line, {
      x: LEFT_X,
      y: top(BLOCK_TOP + LINE_GAP * (i + 2)),
      size: BODY_SIZE,
      fonts: regular,
    })
  );
  let blockBottom = BLOCK_TOP + LINE_GAP * (SELLER_PRINT_LINES.length + 1);

  // Billed To / Received From / Refunded To: the name, then the address (or the state), then the
  // contact on the seller's phone line unless the address runs past it.
  const customer = input.customer;
  const partyLines = [
    ...wrapText(customer.name, MIDDLE_WIDTH, BODY_SIZE, regular),
    ...(spec.partyAddress
      ? customer.addressLines.flatMap((l) =>
          wrapText(l, MIDDLE_WIDTH, BODY_SIZE, regular)
        )
      : wrapText(customer.stateName, MIDDLE_WIDTH, BODY_SIZE, regular)),
  ];
  if (partyLines.length > MAX_ADDRESS_LINES) {
    partyLines.length = MAX_ADDRESS_LINES;
    partyLines[MAX_ADDRESS_LINES - 1] = ellipsize(
      partyLines[MAX_ADDRESS_LINES - 1]!,
      MIDDLE_WIDTH - 10,
      BODY_SIZE,
      regular
    );
  }
  drawText(page, spec.partyTitle, {
    x: MIDDLE_X,
    y: top(BLOCK_TOP),
    size: BODY_SIZE,
    fonts: regular,
  });
  partyLines.forEach((line, i) =>
    drawText(page, line, {
      x: MIDDLE_X,
      y: top(BLOCK_TOP + LINE_GAP * (i + 1)),
      size: BODY_SIZE,
      fonts: regular,
    })
  );
  let contactLine = SELLER_PRINT_LINES.length + 1;
  if (customer.contact.trim()) {
    contactLine = Math.max(contactLine, partyLines.length + 1);
    drawText(page, customer.contact, {
      x: MIDDLE_X,
      y: top(BLOCK_TOP + LINE_GAP * contactLine),
      size: BODY_SIZE,
      fonts: regular,
    });
  }
  blockBottom = Math.max(
    blockBottom,
    BLOCK_TOP + LINE_GAP * Math.max(partyLines.length + 1, contactLine)
  );

  // Document details (right column): a label and a value, 30 pt apart; a value that wraps pushes
  // the next row down.
  let detailY = BLOCK_TOP;
  const valueWidth = RIGHT_EDGE - VALUE_X;
  for (const [label, value] of spec.details) {
    drawText(page, label, {
      x: LABEL_X,
      y: top(detailY),
      size: BODY_SIZE,
      fonts: regular,
    });
    const lines = wrapText(value, valueWidth, BODY_SIZE, regular);
    lines.forEach((line, i) =>
      drawText(page, line, {
        x: VALUE_X,
        y: top(detailY + LINE_GAP * i),
        size: BODY_SIZE,
        fonts: regular,
      })
    );
    blockBottom = Math.max(
      blockBottom,
      detailY + LINE_GAP * (lines.length - 1)
    );
    detailY += Math.max(DETAIL_STEP, LINE_GAP * lines.length + LINE_GAP / 2);
  }

  const tableBottom = drawTable(
    page,
    spec,
    { regular, bold },
    Math.max(TABLE_TOP_MIN, blockBottom + 24)
  );
  drawFooter(page, input.docType, spec.footer, tableBottom, regular);

  return pdf.save();
}

function drawLogo(
  page: PDFPage,
  logo: Awaited<ReturnType<PDFDocument["embedPng"]>>
) {
  // The rounded purple tile, then the wordmark on it (the wordmark file is transparent and has a
  // small margin, so it is placed so that its visible part fills the tile as in the approved layout).
  const tile = {
    x: px(58),
    top: py(63),
    width: px(161),
    height: py(60),
    radius: 9.5,
  };
  page.drawSvgPath(roundedRectPath(tile.width, tile.height, tile.radius), {
    x: tile.x,
    y: top(tile.top),
    color: LOGO_TILE_FILL,
  });
  const scale = 0.2505;
  page.drawImage(logo, {
    x: 26.2,
    y: top(34.2 + logo.height * scale),
    width: logo.width * scale,
    height: logo.height * scale,
  });
}

/** Draws the table and returns the y (from the top) of its bottom edge. */
function drawTable(
  page: PDFPage,
  spec: Spec,
  fonts: { regular: Fonts; bold: Fonts },
  tableTop: number
): number {
  const cols = spec.cols;
  const nCols = cols.length - 1;
  const amountCol = nCols - 1;
  const colWidth = (c: number) => cols[c + 1]! - cols[c]!;

  // Row heights: the item row grows with a long description; every other row is one line high.
  const itemCells = spec.item.map((text, c) =>
    fitCell(text, colWidth(c), fonts.regular, CELL_SIZE)
  );
  const itemHeight = Math.max(...itemCells.map(cellHeight));
  const headerBottom = tableTop + HEADER_HEIGHT;
  const itemBottom = headerBottom + itemHeight;
  const rowHeights = spec.summary.map((row) =>
    row.heightPx ? py(row.heightPx) : ROW_HEIGHT
  );
  const summaryBottoms = rowHeights.map((_, i) =>
    rowHeights.slice(0, i + 1).reduce((sum, h) => sum + h, itemBottom)
  );
  const tableBottom = summaryBottoms[summaryBottoms.length - 1]!;

  // Fills first, so the rules and text sit on top.
  page.drawRectangle({
    x: TABLE_LEFT,
    y: top(headerBottom),
    width: TABLE_RIGHT - TABLE_LEFT,
    height: HEADER_HEIGHT,
    color: HEADER_FILL,
  });
  spec.summary.forEach((row, i) => {
    if (!row.total) return;
    page.drawRectangle({
      x: TABLE_LEFT,
      y: top(summaryBottoms[i]!),
      width: TABLE_RIGHT - TABLE_LEFT,
      height: rowHeights[i]!,
      color: TOTAL_FILL,
    });
  });

  // Frame and horizontal rules.
  page.drawRectangle({
    x: TABLE_LEFT,
    y: top(tableBottom),
    width: TABLE_RIGHT - TABLE_LEFT,
    height: tableBottom - tableTop,
    borderWidth: BORDER.thickness,
    borderColor: BLACK,
  });
  for (const y of [headerBottom, itemBottom, ...summaryBottoms.slice(0, -1)]) {
    page.drawLine({
      start: { x: TABLE_LEFT, y: top(y) },
      end: { x: TABLE_RIGHT, y: top(y) },
      ...BORDER,
    });
  }
  // Column dividers run through the header and item rows; only the Amount divider continues down
  // through the summary rows.
  cols.slice(1, -1).forEach((x, i) => {
    page.drawLine({
      start: { x, y: top(tableTop) },
      end: { x, y: top(i + 1 === amountCol ? tableBottom : itemBottom) },
      ...BORDER,
    });
  });

  // Header.
  spec.headers.forEach((h, c) => {
    const isSno = c === 0;
    const f = h.bold ? fonts.bold : fonts.regular;
    drawCentered(
      page,
      { lines: [h.text], size: isSno ? SNO_HEADER_SIZE : CELL_SIZE },
      cols[c]!,
      cols[c + 1]!,
      tableTop,
      headerBottom,
      f,
      WHITE
    );
  });

  // Item row.
  itemCells.forEach((cell, c) =>
    drawCentered(
      page,
      cell,
      cols[c]!,
      cols[c + 1]!,
      headerBottom,
      itemBottom,
      fonts.regular
    )
  );

  // Summary rows: the label right-aligned against the Amount column, the value centred in it.
  spec.summary.forEach((row, i) => {
    const rowTop = i === 0 ? itemBottom : summaryBottoms[i - 1]!;
    const rowBottom = summaryBottoms[i]!;
    const labelFonts = row.boldLabel ? fonts.bold : fonts.regular;
    const labelWidth = textWidth(row.label, CELL_SIZE, labelFonts);
    drawText(page, row.label, {
      x: cols[amountCol]! - LABEL_GAP - labelWidth,
      y: top((rowTop + rowBottom) / 2 + CELL_SIZE / 3),
      size: CELL_SIZE,
      fonts: labelFonts,
    });
    drawCentered(
      page,
      fitCell(
        row.value,
        colWidth(amountCol),
        row.total ? fonts.bold : fonts.regular,
        CELL_SIZE
      ),
      cols[amountCol]!,
      cols[amountCol + 1]!,
      rowTop,
      rowBottom,
      row.total ? fonts.bold : fonts.regular
    );
  });

  return tableBottom;
}

function drawFooter(
  page: PDFPage,
  docType: BillingDocType,
  footer: Footer,
  tableBottom: number,
  fonts: Fonts
) {
  const leftX = px(44);
  let y = tableBottom + py(footer.gap);
  for (const part of footer.left) {
    y += part.gapBefore ? py(part.gapBefore) - LINE_GAP : 0;
    for (const line of wrapText(
      part.text,
      footer.leftWidth,
      NOTE_SIZE,
      fonts
    )) {
      drawText(page, line, { x: leftX, y: top(y), size: NOTE_SIZE, fonts });
      y += LINE_GAP;
    }
  }

  const rightLines = wrapText(
    DOCUMENT_FOOTER[docType],
    footer.rightWidth,
    NOTE_SIZE,
    fonts
  );
  rightLines.forEach((line, i) =>
    drawText(page, line, {
      x:
        footer.rightAlign === "right"
          ? footer.rightX +
            footer.rightWidth -
            textWidth(line, NOTE_SIZE, fonts)
          : footer.rightX,
      y: top(tableBottom + py(footer.gap) + LINE_GAP * i),
      size: NOTE_SIZE,
      fonts,
    })
  );
}

/** SVG path for a w x h rounded rectangle, origin at its top-left corner. */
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
