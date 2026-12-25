// The sample PDF download with the database and the storage mocked: a failure on the first page is answered before
// any header or byte, a later failure ends the connection, and the one build slot is always given back (end of the
// download, a client that goes away, a download that stalls).
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { Writable } from "node:stream";
import sharp from "sharp";

const db = vi.hoisted(() => ({
  orderSession: { findFirst: vi.fn() },
  pageVersion: { findMany: vi.fn() },
}));
const r2 = vi.hoisted(() => ({
  downloadFileToBuffer: vi.fn(),
  getObjectInfo: vi.fn(),
}));
const logs = vi.hoisted(() => ({ warn: vi.fn(), error: vi.fn() }));

vi.mock("../../src/lib/prisma.js", () => ({ prisma: db }));
vi.mock("../../src/lib/logger.js", () => ({
  logger: { info: vi.fn(), warn: logs.warn, error: logs.error, debug: vi.fn() },
}));
vi.mock("../../src/lib/r2.js", () => ({
  downloadFileToBuffer: r2.downloadFileToBuffer,
  getObjectInfo: r2.getObjectInfo,
  getKeyFromPublicUrl: (url: string) => url,
}));
vi.mock("../../src/services/retiredComicGuard.js", () => ({
  assertComicNotRetired: vi.fn(),
}));

import { streamSamplePdf } from "../../src/services/sampleBook.service.js";
import { SAMPLE_PDF_MAX_HOLD_MS } from "../../src/config/sample.js";

const PAGES = [1, 2, 3];
const selections = PAGES.map((n) => ({
  pageId: `page-${n}`,
  pageVersionId: `version-${n}`,
}));

let png: Buffer;

/** A sink that collects what it is given, or never accepts anything when stalled. */
function sink(stalled = false) {
  const parts: Buffer[] = [];
  const out = new Writable({
    highWaterMark: 16,
    write(chunk, _enc, cb) {
      parts.push(Buffer.from(chunk));
      if (!stalled) cb();
    },
  });
  return { out, parts };
}

const run = (out: Writable, onReady: () => void = () => {}) =>
  streamSamplePdf("session-1", { selections }, out, onReady);

beforeEach(async () => {
  vi.clearAllMocks();
  png ??= await sharp({
    create: { width: 40, height: 60, channels: 3, background: "#c81e1e" },
  })
    .png()
    .toBuffer();
  db.orderSession.findFirst.mockResolvedValue({
    id: "session-1",
    expiresAt: new Date(Date.now() + 60 * 60 * 1000),
    comic: { title: "Space Hero" },
  });
  db.pageVersion.findMany.mockResolvedValue(
    PAGES.map((n) => ({
      id: `version-${n}`,
      pageId: `page-${n}`,
      status: "SD_READY",
      finalImageUrl: `https://files.example.test/page-${n}.png`,
      page: { pageNumber: n },
    }))
  );
  r2.getObjectInfo.mockResolvedValue({ size: 1 });
  r2.downloadFileToBuffer.mockImplementation(async () => png);
});

afterEach(() => {
  vi.useRealTimers();
});

describe("the sample PDF download", () => {
  it("sends the headers once, then the whole file", async () => {
    const { out, parts } = sink();
    const onReady = vi.fn();
    await run(out, onReady);
    expect(onReady).toHaveBeenCalledTimes(1);
    expect(Buffer.concat(parts).subarray(0, 4).toString()).toBe("%PDF");
    expect(r2.downloadFileToBuffer).toHaveBeenCalledTimes(PAGES.length);
  });

  it("answers a failure on the first page before any header or byte, and frees the slot", async () => {
    r2.downloadFileToBuffer.mockRejectedValueOnce(new Error("storage down"));
    const { out, parts } = sink();
    const onReady = vi.fn();
    await expect(run(out, onReady)).rejects.toThrow("storage down");
    expect(onReady).not.toHaveBeenCalled();
    expect(parts).toHaveLength(0);
    // The next build is not refused as busy.
    const next = sink();
    await run(next.out);
    expect(Buffer.concat(next.parts).subarray(0, 4).toString()).toBe("%PDF");
  });

  it("answers a first page that is not an image the same way", async () => {
    r2.downloadFileToBuffer.mockResolvedValueOnce(Buffer.from("not an image"));
    const onReady = vi.fn();
    await expect(run(sink().out, onReady)).rejects.toThrow();
    expect(onReady).not.toHaveBeenCalled();
  });

  it("ends the connection when a later page fails, after the headers", async () => {
    r2.downloadFileToBuffer
      .mockResolvedValueOnce(png)
      .mockRejectedValueOnce(new Error("storage down"));
    const { out } = sink();
    const onReady = vi.fn();
    await expect(run(out, onReady)).resolves.toBeUndefined();
    expect(onReady).toHaveBeenCalledTimes(1);
    expect(logs.error).toHaveBeenCalledTimes(1);
    // The slot is free again.
    await run(sink().out);
  });

  it("gives the slot back when the client goes away", async () => {
    const stalled = sink(true);
    const ready = new Promise<void>((resolve) => {
      void run(stalled.out, resolve).catch(() => {});
    });
    await ready;
    await expect(run(sink().out)).rejects.toThrow(/Another sample PDF/);
    stalled.out.destroy();
    await new Promise((resolve) => setImmediate(resolve));
    await run(sink().out);
  });

  it("cuts a download that stalls after the longest hold and gives the slot back", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const stalled = sink(true);
    const ready = new Promise<void>((resolve) => {
      void run(stalled.out, resolve).catch(() => {});
    });
    await ready;
    await expect(run(sink().out)).rejects.toThrow(/Another sample PDF/);
    await vi.advanceTimersByTimeAsync(SAMPLE_PDF_MAX_HOLD_MS + 1);
    expect(stalled.out.destroyed).toBe(true);
    expect(logs.warn).toHaveBeenCalledTimes(1);
    await run(sink().out);
  });
});
