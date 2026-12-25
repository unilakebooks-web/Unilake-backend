/** One page of an image-only PDF: a finished JPEG, drawn over the whole page (1 pixel = 1 point). */
export interface PdfImagePage {
  jpeg: Buffer;
  width: number;
  height: number;
  /** Colour channels of the JPEG: 1 (grey) or 3 (RGB). */
  channels: number;
}

const COLOUR_SPACES: Record<number, string> = { 1: "DeviceGray", 3: "DeviceRGB" };

/** A PDF text string: UTF-16 with a byte order mark, written as hex so no character needs escaping. */
function pdfText(text: string): string {
  const utf16 = Buffer.from(`\uFEFF${text}`, "utf16le").swap16();
  return `<${utf16.toString("hex").toUpperCase()}>`;
}

/**
 * Writes an image-only PDF one page at a time, so a book of any size never has to be held in memory:
 * only the page being written is. Each page is taken from `pages` only when the reader is ready for it,
 * which is what lets a slow download hold the next page back.
 *
 * The file is plain PDF 1.4 objects with a classic cross-reference table at the end (the object order is
 * fixed in advance, so nothing is rewritten): catalog 1, page tree 2, info 3, then image, content and page
 * for every page. pdf-lib reads the result back.
 */
export async function* imagePdfChunks(
  title: string,
  pages: AsyncIterable<PdfImagePage>
): AsyncGenerator<Buffer> {
  const offsets: number[] = [];
  let written = 0;
  const part = (data: string | Buffer): Buffer => {
    const buf = typeof data === "string" ? Buffer.from(data, "latin1") : data;
    written += buf.length;
    return buf;
  };
  const startObject = (id: number): void => {
    offsets[id] = written;
  };

  yield part("%PDF-1.4\n%\xE2\xE3\xCF\xD3\n");
  startObject(1);
  yield part("1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n");
  startObject(3);
  yield part(`3 0 obj\n<< /Title ${pdfText(title)} /Producer (Unilake) >>\nendobj\n`);

  const pageIds: number[] = [];
  for await (const page of pages) {
    const colourSpace = COLOUR_SPACES[page.channels];
    if (!colourSpace) {
      throw new Error(`Unsupported number of colour channels: ${page.channels}`);
    }
    const imageId = 4 + pageIds.length * 3;
    const contentId = imageId + 1;
    const pageId = imageId + 2;
    pageIds.push(pageId);
    const { width, height } = page;

    startObject(imageId);
    yield part(
      `${imageId} 0 obj\n<< /Type /XObject /Subtype /Image /Width ${width} /Height ${height} ` +
        `/ColorSpace /${colourSpace} /BitsPerComponent 8 /Filter /DCTDecode /Length ${page.jpeg.length} >>\nstream\n`
    );
    yield part(page.jpeg);
    yield part("\nendstream\nendobj\n");

    const content = `q\n${width} 0 0 ${height} 0 0 cm\n/Im0 Do\nQ\n`;
    startObject(contentId);
    yield part(
      `${contentId} 0 obj\n<< /Length ${content.length} >>\nstream\n${content}endstream\nendobj\n`
    );

    startObject(pageId);
    yield part(
      `${pageId} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${width} ${height}] ` +
        `/Resources << /XObject << /Im0 ${imageId} 0 R >> >> /Contents ${contentId} 0 R >>\nendobj\n`
    );
  }

  startObject(2);
  yield part(
    `2 0 obj\n<< /Type /Pages /Count ${pageIds.length} /Kids [${pageIds.map((id) => `${id} 0 R`).join(" ")}] >>\nendobj\n`
  );

  const size = 4 + pageIds.length * 3;
  const xrefAt = written;
  let xref = `xref\n0 ${size}\n0000000000 65535 f \n`;
  for (let id = 1; id < size; id++) {
    xref += `${String(offsets[id]).padStart(10, "0")} 00000 n \n`;
  }
  xref += `trailer\n<< /Size ${size} /Root 1 0 R /Info 3 0 R >>\nstartxref\n${xrefAt}\n%%EOF\n`;
  yield part(xref);
}
