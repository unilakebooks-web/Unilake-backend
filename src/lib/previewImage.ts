// The watermarked copy of a page bought as paid preview. The text is drawn as outlines, not as
// SVG text: the production image has no system fonts (see jobs/workers/sd/textStamp.ts).

import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import opentype from "opentype.js";
import sharp from "sharp";
import {
  PREVIEW_IMAGE_MAX_EDGE,
  PREVIEW_IMAGE_QUALITY,
  PREVIEW_WATERMARK_TEXT,
} from "../config/paidPreview.js";

const FONT_FILE = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../assets/fonts/NotoSans-Bold.ttf"
);

let font: Promise<opentype.Font> | undefined;

const loadFont = () =>
  (font ??= readFile(FONT_FILE).then((bytes) =>
    opentype.parse(
      bytes.buffer.slice(
        bytes.byteOffset,
        bytes.byteOffset + bytes.byteLength
      ) as ArrayBuffer
    )
  ));

/** One glyph at a time: no shaping is needed for plain capitals. */
async function watermarkPath(
  size: number
): Promise<{ d: string; width: number }> {
  const face = await loadFont();
  const scale = size / face.unitsPerEm;
  let x = 0;
  let d = "";
  for (const char of PREVIEW_WATERMARK_TEXT) {
    const glyph = face.charToGlyph(char);
    d += glyph.getPath(x, 0, size).toPathData(1);
    x += (glyph.advanceWidth ?? 0) * scale;
  }
  return { d, width: x };
}

export async function buildPreviewImage(buffer: Buffer): Promise<Buffer> {
  const resized = await sharp(buffer)
    .resize({
      width: PREVIEW_IMAGE_MAX_EDGE,
      height: PREVIEW_IMAGE_MAX_EDGE,
      fit: "inside",
      withoutEnlargement: true,
    })
    .png()
    .toBuffer({ resolveWithObject: true });
  const { width, height } = resized.info;

  const size = Math.max(10, Math.round(width / 22));
  const mark = await watermarkPath(size);
  const stepX = mark.width + size * 3;
  const stepY = size * 5;
  // Tiled over a square wider than the page, then turned, so the corners are covered too.
  const reach = Math.ceil(Math.hypot(width, height));
  let marks = "";
  for (let row = 0, y = -reach; y < reach; row++, y += stepY) {
    for (let x = -reach - (row % 2) * (stepX / 2); x < reach; x += stepX) {
      marks += `<use href="#m" x="${Math.round(x)}" y="${Math.round(y)}"/>`;
    }
  }
  const overlay = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">
<defs><path id="m" d="${mark.d}"/></defs>
<g transform="translate(${width / 2} ${height / 2}) rotate(-30)" fill="#ffffff" fill-opacity="0.45" stroke="#000000" stroke-opacity="0.3" stroke-width="1">${marks}</g>
</svg>`;

  return sharp(resized.data)
    .composite([{ input: Buffer.from(overlay), top: 0, left: 0 }])
    .webp({ quality: PREVIEW_IMAGE_QUALITY })
    .toBuffer();
}
