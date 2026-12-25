// src/services/billing/pdf/pdfKit.ts
//
// Drawing helpers shared by the billing document renderers: fonts, text runs, wrapping and money
// formatting. Copied from the helpers in services/billOfSupply.service.ts (which are private there
// and which that file's own renderer keeps using), so the old bill stays exactly as it is.

import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
// @pdf-lib/fontkit's Indic (Devanagari) shaper is compiled with Babel generators but does not
// bundle their runtime, so laying out Hindi text throws "regeneratorRuntime is not defined"
// without this global install.
import "regenerator-runtime/runtime.js";
import fontkit from "@pdf-lib/fontkit";
import {
  PDFDocument,
  StandardFonts,
  rgb,
  type PDFFont,
  type PDFPage,
} from "pdf-lib";
import { CURRENCY_PREFIX } from "./billingPdfText.js";

const ASSETS_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../assets"
);

export const IST = "Asia/Kolkata";
export const BLACK = rgb(0, 0, 0);
export const WHITE = rgb(1, 1, 1);

// -- Fonts -------------------------------------------------------------------
//
// A document whose every character the built-in Helvetica can encode (WinAnsi) uses Helvetica and
// Helvetica Bold, which are not embedded, so the file stays small and looks like the approved layouts.
// Any other document uses Noto Sans for Latin text and the rupee sign and Noto Sans Devanagari for
// Hindi. A string is split into runs and each run drawn in whichever font has its glyphs, so a Hindi
// name prints instead of crashing the PDF. Characters no font has are printed as "?".

export type FontPair = { font: PDFFont; chars: Set<number> };
/**
 * `deva` is null on documents with no Hindi text. `scale` multiplies every font size: the layout
 * is tuned for Noto Sans, and Helvetica runs narrower, so it is set a little larger.
 */
export type Fonts = { latin: FontPair; deva: FontPair | null; scale: number };

/** Noto Sans is about 4 to 5 percent wider than Helvetica; this keeps the line widths of the approved layouts. */
const HELVETICA_SCALE = 1.02;

const DEVANAGARI = /[ऀ-ॿ꣠-ꣿ]/;
export const hasDevanagari = (text: string): boolean => DEVANAGARI.test(text);

/** Zero-width joiner / non-joiner, which steer how Devanagari letters combine. */
const JOINERS = /[‌‍]/;

/** True when Helvetica can print every character of the text (they are all in WinAnsi). */
export async function isStandardFontText(text: string): Promise<boolean> {
  const doc = await PDFDocument.create();
  const chars = new Set(
    (await doc.embedFont(StandardFonts.Helvetica)).getCharacterSet()
  );
  for (const ch of text) {
    if (!chars.has(ch.codePointAt(0)!)) return false;
  }
  return true;
}

/**
 * `text` is everything the document prints that could fall outside WinAnsi. When it all fits,
 * Helvetica is used and nothing is embedded. Otherwise the Noto fonts are embedded WHOLE
 * (`subset: false`): pdf-lib's subsetting drops glyphs from them (letters go missing from the page
 * and from text extraction). The Devanagari pair is embedded only when the text contains Hindi.
 */
export async function embedFonts(pdf: PDFDocument, text: string) {
  if (await isStandardFontText(text)) {
    const standard = async (name: StandardFonts): Promise<Fonts> => {
      const font = await pdf.embedFont(name);
      return {
        latin: { font, chars: new Set(font.getCharacterSet()) },
        deva: null,
        scale: HELVETICA_SCALE,
      };
    };
    return {
      regular: await standard(StandardFonts.Helvetica),
      bold: await standard(StandardFonts.HelveticaBold),
    };
  }

  pdf.registerFontkit(fontkit);
  const needsDevanagari = hasDevanagari(text);
  const embed = async (file: string): Promise<FontPair> => {
    const bytes = await readFile(path.join(ASSETS_DIR, "fonts", file));
    const font = await pdf.embedFont(bytes, { subset: false });
    return { font, chars: new Set(font.getCharacterSet()) };
  };

  const [regular, bold, devaRegular, devaBold] = await Promise.all([
    embed("NotoSans-Regular.ttf"),
    embed("NotoSans-Bold.ttf"),
    needsDevanagari ? embed("NotoSansDevanagari-Regular.ttf") : null,
    needsDevanagari ? embed("NotoSansDevanagari-Bold.ttf") : null,
  ]);

  return {
    regular: { latin: regular, deva: devaRegular, scale: 1 } as Fonts,
    bold: { latin: bold, deva: devaBold, scale: 1 } as Fonts,
  };
}

export async function loadLogoBytes(): Promise<Buffer> {
  return readFile(path.join(ASSETS_DIR, "billing-logo.png"));
}

type Run = { text: string; font: PDFFont };

/**
 * Splits text into runs, each drawn in one font. Devanagari goes to the Devanagari font first, and
 * spaces and joiners inside Hindi stay in the Hindi run so a phrase is shaped as one piece.
 * Everything else uses Noto Sans; anything neither font has prints as "?".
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
      (DEVANAGARI.test(ch) ||
        (inHindiRun && (/\s/.test(ch) || JOINERS.test(ch))));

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
 * pdf-lib measures Devanagari with the shaper's mark positioning but draws it without, so a Hindi
 * run comes out wider on the page than it measures. Padding the measurement keeps wrapped Hindi
 * inside its column.
 */
const DEVANAGARI_WIDTH_FACTOR = 1.25;

function runWidth(run: Run, size: number, fonts: Fonts): number {
  const width = run.font.widthOfTextAtSize(run.text, size * fonts.scale);
  return run.font === fonts.deva?.font
    ? width * DEVANAGARI_WIDTH_FACTOR
    : width;
}

export function textWidth(text: string, size: number, fonts: Fonts): number {
  return toRuns(text, fonts).reduce(
    (sum, run) => sum + runWidth(run, size, fonts),
    0
  );
}

export function drawText(
  page: PDFPage,
  text: string,
  opts: {
    x: number;
    y: number;
    size: number;
    fonts: Fonts;
    color?: ReturnType<typeof rgb>;
  }
) {
  let x = opts.x;
  for (const run of toRuns(text, opts.fonts)) {
    page.drawText(run.text, {
      x,
      y: opts.y,
      size: opts.size * opts.fonts.scale,
      font: run.font,
      color: opts.color ?? BLACK,
    });
    x += runWidth(run, opts.size, opts.fonts);
  }
}

/** Word-wraps to `maxWidth`; a single word longer than the line is split. */
export function wrapText(
  text: string,
  maxWidth: number,
  size: number,
  fonts: Fonts
): string[] {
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

/** Cuts text short with an ellipsis so it fits `maxWidth`. */
export function ellipsize(
  text: string,
  maxWidth: number,
  size: number,
  fonts: Fonts
): string {
  if (textWidth(text, size, fonts) <= maxWidth) return text;
  let body = text.replace(/…$/, "");
  while (body.length > 1 && textWidth(`${body}…`, size, fonts) > maxWidth) {
    body = body.slice(0, -1).trimEnd();
  }
  return `${body}…`;
}

// -- Formatting --------------------------------------------------------------

const MONEY = /^(-?)(\d+)(?:\.(\d{1,2}))?$/;

/**
 * "1049.00" -> "1,049.00", with Indian digit grouping ("100000.00" -> "1,00,000.00"). Works on the
 * decimal string itself, never through a float. A leading "-" is kept in front of the currency
 * prefix (empty on the approved layouts).
 */
export function formatMoney(value: string): string {
  const match = MONEY.exec(value.trim());
  if (!match) throw new Error(`Not a money value: ${JSON.stringify(value)}`);
  const [, sign, whole, fraction = ""] = match;
  const head = whole!.replace(/^0+(?=\d)/, "");
  const grouped =
    head.length <= 3
      ? head
      : `${head.slice(0, -3).replace(/\B(?=(\d{2})+(?!\d))/g, ",")},${head.slice(-3)}`;
  return `${sign}${CURRENCY_PREFIX}${grouped}.${fraction.padEnd(2, "0")}`;
}

/** True when a money string is zero ("0", "0.0", "-0.00"). */
export const isZeroMoney = (value: string): boolean =>
  /^-?0+(\.0+)?$/.test(value.trim());

/** "+0.01" or "-0.01": the sign is always shown, for a round off. */
export function formatSignedMoney(value: string): string {
  const text = formatMoney(value);
  return text.startsWith("-") ? text : `+${text}`;
}

/** "-49.00": the amount with a minus sign in front, for a deduction. */
export function formatDeduction(value: string): string {
  const text = formatMoney(value);
  return text.startsWith("-") ? text : `-${text}`;
}

/** "29/10/2026", the calendar date in India time. */
export function formatDate(date: Date): string {
  return date.toLocaleDateString("en-GB", { timeZone: IST });
}
