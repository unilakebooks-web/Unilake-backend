import { describe, expect, it } from "vitest";
import { Readable } from "node:stream";
import sharp from "sharp";
import { PDFDocument } from "pdf-lib";
import { imagePdfChunks, type PdfImagePage } from "../../src/utils/imagePdf.js";

async function jpegPage(
  width: number,
  height: number,
  channels: 1 | 3
): Promise<PdfImagePage> {
  const jpeg = await sharp({
    create: {
      width,
      height,
      channels: 3,
      background: { r: 200, g: 40, b: 40 },
    },
  })
    .toColourspace(channels === 1 ? "b-w" : "srgb")
    .jpeg()
    .toBuffer();
  const meta = await sharp(jpeg).metadata();
  return { jpeg, width, height, channels: meta.channels as number };
}

async function* from(pages: PdfImagePage[]) {
  for (const page of pages) yield page;
}

async function collect(gen: AsyncIterable<Buffer>): Promise<Buffer> {
  const parts: Buffer[] = [];
  for await (const part of gen) parts.push(part);
  return Buffer.concat(parts);
}

describe("imagePdfChunks", () => {
  it("writes a PDF that pdf-lib reads back, pages in order at their own size", async () => {
    const pages = [
      await jpegPage(50, 60, 3),
      await jpegPage(40, 60, 1),
      await jpegPage(33, 71, 3),
    ];
    const bytes = await collect(imagePdfChunks("Treehouse (sample)", from(pages)));
    expect(bytes.subarray(0, 8).toString("latin1")).toBe("%PDF-1.4");
    expect(bytes.subarray(-6).toString("latin1")).toBe("%%EOF\n");
    const doc = await PDFDocument.load(bytes);
    expect(doc.getPageCount()).toBe(3);
    expect(doc.getPage(0).getSize()).toEqual({ width: 50, height: 60 });
    expect(doc.getPage(1).getSize()).toEqual({ width: 40, height: 60 });
    expect(doc.getPage(2).getSize()).toEqual({ width: 33, height: 71 });
    expect(doc.getTitle()).toBe("Treehouse (sample)");
  });

  it("points the cross-reference table at the real start of every object", async () => {
    const bytes = await collect(
      imagePdfChunks("x", from([await jpegPage(20, 20, 3), await jpegPage(20, 30, 3)]))
    );
    const text = bytes.toString("latin1");
    const start = Number(/startxref\n(\d+)\n/.exec(text)![1]);
    expect(text.startsWith("xref\n", start)).toBe(true);
    const entries = text
      .slice(start)
      .split("\n")
      .filter((line) => /^\d{10} 00000 n $/.test(line));
    expect(entries.length).toBe(3 + 2 * 3);
    entries.forEach((line, index) => {
      expect(text.startsWith(`${index + 1} 0 obj`, Number(line.slice(0, 10)))).toBe(
        true
      );
    });
  });

  it("keeps the title safe whatever characters it has", async () => {
    const bytes = await collect(
      imagePdfChunks("A (b) \\ Aarav \u0905\u0930\u0935", from([await jpegPage(10, 10, 3)]))
    );
    expect((await PDFDocument.load(bytes)).getTitle()).toBe(
      "A (b) \\ Aarav \u0905\u0930\u0935"
    );
  });

  it("writes a valid empty book", async () => {
    const bytes = await collect(imagePdfChunks("Empty", from([])));
    expect((await PDFDocument.load(bytes)).getPageCount()).toBe(0);
  });

  it("refuses a colour layout it cannot describe", async () => {
    const page = { ...(await jpegPage(10, 10, 3)), channels: 4 };
    await expect(collect(imagePdfChunks("x", from([page])))).rejects.toThrow(
      /colour channels/
    );
  });

  it("asks for the next page only when the reader wants more", async () => {
    let made = 0;
    const one = await jpegPage(10, 10, 3);
    async function* lazy() {
      for (let i = 0; i < 5; i++) {
        made++;
        yield one;
      }
    }
    const stream = Readable.from(imagePdfChunks("x", lazy()), { objectMode: false });
    const reader = stream[Symbol.asyncIterator]();
    await reader.next();
    await reader.next();
    expect(made).toBe(0);
    stream.destroy();
  });

  it("does not hold the whole book: a long book is written page by page", async () => {
    const one = await jpegPage(10, 10, 3);
    let live = 0;
    let most = 0;
    async function* many() {
      for (let i = 0; i < 200; i++) {
        live++;
        most = Math.max(most, live);
        yield { ...one, jpeg: Buffer.from(one.jpeg) };
        live--;
      }
    }
    const bytes = await collect(imagePdfChunks("x", many()));
    expect(most).toBe(1);
    expect((await PDFDocument.load(bytes)).getPageCount()).toBe(200);
  });
});
