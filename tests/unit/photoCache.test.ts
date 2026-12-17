import { describe, it, expect, vi, beforeEach } from "vitest";
import sharp from "sharp";

const r2Mock = vi.hoisted(() => ({
  getObjectInfo: vi.fn(),
  downloadFileToBuffer: vi.fn(),
}));
vi.mock("../../src/lib/r2.js", () => r2Mock);
vi.mock("../../src/lib/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import {
  acquirePhoto,
  releasePhoto,
} from "../../src/jobs/workers/sd/photoCache.js";
import {
  MAX_PHOTO_BYTES,
  MAX_PHOTO_PIXELS,
} from "../../src/config/photoUpload.js";

beforeEach(() => vi.clearAllMocks());

describe("acquirePhoto size check", () => {
  it("refuses an over-size object without downloading it", async () => {
    r2Mock.getObjectInfo.mockResolvedValue({
      contentLength: MAX_PHOTO_BYTES + 1,
    });
    await expect(
      acquirePhoto("big", "sessions/big/photo.jpg")
    ).rejects.toThrow("Child photo is missing or larger than allowed");
    expect(r2Mock.downloadFileToBuffer).not.toHaveBeenCalled();
  });

  it("refuses a missing object", async () => {
    r2Mock.getObjectInfo.mockResolvedValue(null);
    await expect(
      acquirePhoto("gone", "sessions/gone/photo.jpg")
    ).rejects.toThrow("Child photo is missing or larger than allowed");
    expect(r2Mock.downloadFileToBuffer).not.toHaveBeenCalled();
  });

  it("downloads an object within the limit", async () => {
    r2Mock.getObjectInfo.mockResolvedValue({ contentLength: 1000 });
    r2Mock.downloadFileToBuffer.mockResolvedValue(
      Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16])
    );
    await expect(
      acquirePhoto("ok", "sessions/ok/photo.jpg")
    ).resolves.toBeDefined();
    releasePhoto("ok");
  });

  it("refuses downloaded bytes that do not match the key's extension", async () => {
    r2Mock.getObjectInfo.mockResolvedValue({ contentLength: 1000 });
    r2Mock.downloadFileToBuffer.mockResolvedValue(
      Buffer.from("<svg xmlns='x'></svg>")
    );
    await expect(
      acquirePhoto("sig", "sessions/sig/photo.jpg")
    ).rejects.toThrow("Child photo is not a JPG, PNG or WebP image");
  });

  it("accepts PNG bytes with a png key", async () => {
    r2Mock.getObjectInfo.mockResolvedValue({ contentLength: 1000 });
    r2Mock.downloadFileToBuffer.mockResolvedValue(
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    );
    await expect(
      acquirePhoto("png", "sessions/png/photo.png")
    ).resolves.toBeDefined();
    releasePhoto("png");
  });

  it("refuses a key with no extension", async () => {
    r2Mock.getObjectInfo.mockResolvedValue({ contentLength: 1000 });
    r2Mock.downloadFileToBuffer.mockResolvedValue(
      Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16])
    );
    await expect(
      acquirePhoto("noext", "sessions/noext/photo")
    ).rejects.toThrow("not a JPG, PNG or WebP");
  });

  it("refuses a PNG stored under a jpg key", async () => {
    r2Mock.getObjectInfo.mockResolvedValue({ contentLength: 1000 });
    r2Mock.downloadFileToBuffer.mockResolvedValue(
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    );
    await expect(
      acquirePhoto("mix", "sessions/mix/photo.jpg")
    ).rejects.toThrow("not a JPG, PNG or WebP");
  });

  it("accepts WebP bytes with a webp key", async () => {
    r2Mock.getObjectInfo.mockResolvedValue({ contentLength: 1000 });
    r2Mock.downloadFileToBuffer.mockResolvedValue(
      Buffer.from("RIFF\u0000\u0000\u0000\u0000WEBPVP8 ", "latin1")
    );
    await expect(
      acquirePhoto("webp", "sessions/webp/photo.webp")
    ).resolves.toBeDefined();
    releasePhoto("webp");
  });

  it("accepts JPEG bytes with an upper-case JPG key", async () => {
    r2Mock.getObjectInfo.mockResolvedValue({ contentLength: 1000 });
    r2Mock.downloadFileToBuffer.mockResolvedValue(
      Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16])
    );
    await expect(
      acquirePhoto("upper", "sessions/upper/photo.JPG")
    ).resolves.toBeDefined();
    releasePhoto("upper");
  });

  it("refuses WebP bytes stored under a png key", async () => {
    r2Mock.getObjectInfo.mockResolvedValue({ contentLength: 1000 });
    r2Mock.downloadFileToBuffer.mockResolvedValue(
      Buffer.from("RIFF\u0000\u0000\u0000\u0000WEBPVP8 ", "latin1")
    );
    await expect(
      acquirePhoto("webpng", "sessions/webpng/photo.png")
    ).rejects.toThrow("not a JPG, PNG or WebP");
  });

  it("refuses a buffer larger than allowed even when the size check passed", async () => {
    r2Mock.getObjectInfo.mockResolvedValue({ contentLength: 1000 });
    const big = Buffer.alloc(MAX_PHOTO_BYTES + 1);
    big[0] = 0xff;
    big[1] = 0xd8;
    big[2] = 0xff;
    r2Mock.downloadFileToBuffer.mockResolvedValue(big);
    await expect(
      acquirePhoto("swap", "sessions/swap/photo.jpg")
    ).rejects.toThrow("Child photo is larger than allowed");
  });
});

describe("pixel limit", () => {
  it("makes sharp refuse a small file that claims too many pixels", async () => {
    const side = Math.ceil(Math.sqrt(MAX_PHOTO_PIXELS)) + 10;
    const bomb = await sharp({
      create: {
        width: side,
        height: side,
        channels: 3,
        background: { r: 0, g: 0, b: 0 },
      },
    })
      .png({ compressionLevel: 9 })
      .toBuffer();
    expect(bomb.length).toBeLessThan(MAX_PHOTO_BYTES);
    await expect(
      sharp(bomb, { limitInputPixels: MAX_PHOTO_PIXELS }).jpeg().toBuffer()
    ).rejects.toThrow();
  });
});
